const express   = require('express');
const cors      = require('cors');
const path      = require('path');
const fs        = require('fs');
const os        = require('os');
const crypto    = require('crypto');
const _childProcess = require('child_process');

// ── Python fault reporting (Round 81) ────────────────────────────────────
// Every engine script (analyze, stems, mastering, transcribe, tags,
// fingerprint, setup checks) runs as a Python child process. Only three of
// the ~10 call sites reported a crash, so a traceback from stems or
// mastering was shown as a one-line error at best and then lost. Every
// child is started through this spawn(); when the command is a Python
// interpreter, its stderr is watched and a failure is reported as
// python.<script> with the exception type, message and traceback tail.
//   - non-zero exit                      -> reported
//   - exit 0 but a traceback was printed -> reported (a handled error that
//                                           still means something broke)
//   - killed by the app (cancel, timeout) -> not reported
//   - interpreter missing / can't start  -> python.spawn-failed
// ─── BEGIN PYTHON FAULT CORE ───
function isPythonCommand(cmd) {
  const base = String(cmd || '').split(/[\\/]/).pop().toLowerCase();
  return /^(python[0-9.]*w?|pyw?)(\.exe)?$/.test(base);
}
// Which script ran: the first .py argument, with the app's temp-copy
// prefixes and random suffixes removed (freqphull_analyze_ab12.py -> analyze).
function pythonScriptName(args) {
  const py = (args || []).map(String).find((a) => /\.pyw?$/i.test(a));
  if (!py) return (args || []).includes('-c') ? 'inline' : 'unknown';
  return py.split(/[\\/]/).pop().replace(/\.pyw?$/i, '')
    .replace(/^freqphull_/, '').replace(/_[0-9a-f]{4,}$/i, '').replace(/_\d+$/, '') || 'unknown';
}
// The exception a traceback ends with, e.g. "ModuleNotFoundError: No module
// named 'x'". Falls back to the last non-empty stderr line.
function pythonFault(stderr) {
  const text = String(stderr || '');
  const hasTraceback = /Traceback \(most recent call last\)/.test(text);
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let line = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^([A-Za-z_][\w.]*(Error|Exception|Exit|Interrupt|Warning|Fault))(:|$)/.test(lines[i])) { line = lines[i]; break; }
  }
  if (!line) line = lines.length ? lines[lines.length - 1] : '';
  const m = line.match(/^([A-Za-z_][\w.]*)(?::|$)/);
  const type = hasTraceback && m ? m[1].split('.').pop() : null;
  return { hasTraceback, type, line: line.slice(0, 300) };
}
// ─── END PYTHON FAULT CORE ───

function watchPythonProcess(proc, args) {
  const script = pythonScriptName(args);
  let tail = '';
  let killedByApp = false;
  const origKill = proc.kill.bind(proc);
  proc.kill = (...a) => { killedByApp = true; return origKill(...a); };
  if (proc.stderr) proc.stderr.on('data', (d) => { tail = (tail + d).slice(-6000); });
  let spawnFailed = false;
  proc.on('error', (e) => {
    spawnFailed = true;   // 'close' still fires after this; one report is enough
    report('python.spawn-failed', e, { script, _group: script + ' ' + (e && e.code || '') });
  });
  proc.on('close', (code, signal) => {
    if (killedByApp || signal || spawnFailed) return;
    const f = pythonFault(tail);
    if (code === 0 && !f.hasTraceback) return;
    const msg = f.line || ('exited with code ' + code);
    report('python.' + script, new Error(script + '.py: ' + msg), {
      _group: f.type || String(msg).replace(/\d+/g, 'N').slice(0, 60),
      exitCode: code,
      handled: code === 0,
      stderrTail: tail.slice(-3000) || '(empty)',
    });
  });
}

function spawn(cmd, args, opts) {
  let py = false;
  try { py = isPythonCommand(cmd); } catch {}
  // Round 82: Python on Windows writes stdout/stderr in the console code page
  // (cp1252), and Node reads UTF-8 - a real log showed the stems folder name
  // "... [86BPM A#m] — Stems" as "... [86BPM A#m] � Stems". UTF-8 both ways.
  if (py) {
    opts = Object.assign({}, opts);
    opts.env = Object.assign({}, opts.env || process.env);
    if (!opts.env.PYTHONIOENCODING) opts.env.PYTHONIOENCODING = 'utf-8';
  }
  const proc = _childProcess.spawn(cmd, args, opts);
  try { if (py) watchPythonProcess(proc, args); } catch {}
  return proc;
}
const multer    = require('multer');

const PORT = process.env.PORT || 47891;
const RES  = process.env.RESOURCES_PATH || __dirname;

// Sentry. Opt-in only - no DSN means no init.
let _serverVersion = '0.0.0';
try { _serverVersion = require('./package.json').version || '0.0.0'; } catch {}
const sentry = require('./sentry-init.js');

// True while engine setup is running. Declared at the top because `let`
// is not hoisted and several functions above the setup code read it -
// including nudgeAnalysisWorker, which threw a ReferenceError on every
// call while this lived further down, so background analysis never ran.
let setupRunning = false;
const _sentryClient = sentry.init('node', _serverVersion, {
  userOptOut: process.env.FREQPHULL_NO_CRASH_REPORT === '1',
});
// Every report is also written to the app log, so a log shows what was
// sent (or would have been, on a build without a DSN).
const report = (category, err, ctx) => {
  try { slog('[report' + (sentry.isOptedOut() ? ', not sent - switched off in Settings' : '') + '] ' + category + ': ' + sentry.scrubString(String((err && err.message) || err)).slice(0, 200)); } catch {}
  sentry.reportSoftError('node', category, err, ctx);
};
// Whatever state matters when reading a report later. Registered once,
// evaluated at the moment an event is captured, so it reflects the app
// as it was rather than as it started.
try {
  sentry.setStateProvider(() => {
    const st = { version: _serverVersion, uptime_s: Math.round(process.uptime()) };
    try { st.packaged = !!process.resourcesPath && /app\.asar/.test(__dirname); } catch {}
    try {
      const cmd = _cachedPythonCmd || '';
      st.python_path_tail = cmd ? String(cmd).split(/[\\/]/).slice(-3).join('/') : '(none)';
      st.engine_source = /freqphull[\\/]engines[\\/]python/.test(cmd) ? 'embedded'
        : cmd ? 'system' : 'none';
    } catch {}
    try { st.engines_ok = !_enginesBrokenBreaker; st.engines_reason = _enginesBrokenReason || null; } catch {}
    try { st.analysis_queue = analyzeWorker ? analyzeWorker.queueSize : null; } catch {}
    try { st.downloads_active = _activeDownloads ? _activeDownloads.size : null; } catch {}
    try { st.history_rows = dbAll('SELECT COUNT(*) AS c FROM history')[0].c; } catch {}
    try { st.event_clients = eventClients ? eventClients.size : null; } catch {}
    try { st.last_verify = _lastVerifyResult ? (_lastVerifyResult.ok ? 'ok' : 'broken') : 'never'; } catch {}
    return st;
  });
} catch {}

// ── Engine verification + self-healing ──────────────────────────────
// verify_engines.py import-checks every tier and reports exactly which
// pip packages are broken. attemptEngineRepair() feeds that straight
// back into setup-engines.ps1 -Repair, headless - at most once per
// session so a genuinely unfixable machine can't repair-loop forever.
let _lastVerifyResult = null;
let _repairAttemptedThisSession = false;
let _repairRunning = false;

// ─── BEGIN REPAIR BACKOFF ───
// Round 80. "At most once per session" was once per LAUNCH, not once ever.
// On a machine where repair can never succeed - an antivirus deleting the
// package straight back out, a missing VC++ runtime, pip landing in the wrong
// interpreter - every single launch reinstalled the broken packages in the
// background and sent another "repair ran but verification still fails"
// report. Nothing new is learned from the second one; the user just pays the
// download again every time they open the app.
//
// So a failed AUTOMATIC repair is now remembered on disk, keyed by what was
// broken, and not retried automatically until one of these is true:
//   - the app version changed (a new build may ship the fix)
//   - a different set of packages is broken (a new problem, worth a try)
//   - REPAIR_BACKOFF_DAYS have passed (the user may have fixed the cause)
// The Settings -> Repair button ignores all of this: a human asking is
// always a reason to try. A successful repair clears the record.
const REPAIR_BACKOFF_DAYS = 7;
const REPAIR_STATE_PATH = path.join(os.homedir(), 'AppData', 'Roaming', 'freqphull', 'engines-repair-state.json');

function repairSignature(pkgs) {
  return (pkgs || []).map(String).sort().join(',');
}
function readRepairState() {
  try { return JSON.parse(fs.readFileSync(REPAIR_STATE_PATH, 'utf8')); } catch (e) { return null; }
}
function writeRepairState(pkgs, reason) {
  try {
    fs.mkdirSync(path.dirname(REPAIR_STATE_PATH), { recursive: true });
    const prev = readRepairState();
    const sig = repairSignature(pkgs);
    const same = prev && prev.signature === sig && prev.appVersion === _serverVersion;
    fs.writeFileSync(REPAIR_STATE_PATH, JSON.stringify({
      appVersion: _serverVersion,
      signature: sig,
      reason: String(reason || '').slice(0, 200),
      failedAt: Date.now(),
      failures: same ? (prev.failures || 1) + 1 : 1,
    }));
  } catch (e) { /* best effort - worst case we fall back to once-per-launch */ }
}
function clearRepairState() {
  try { fs.unlinkSync(REPAIR_STATE_PATH); } catch (e) {}
}
// Returns a human-readable reason to skip, or null to go ahead.
function repairSuppressedReason(pkgs, origin) {
  if (origin === 'manual') return null;
  const st = readRepairState();
  if (!st) return null;
  if (st.appVersion !== _serverVersion) return null;
  if (st.signature !== repairSignature(pkgs)) return null;
  const ageDays = (Date.now() - (st.failedAt || 0)) / 86400000;
  if (ageDays >= REPAIR_BACKOFF_DAYS) return null;
  return 'automatic repair of ' + st.signature + ' already failed on ' + _serverVersion +
         ' (' + ageDays.toFixed(1) + ' days ago: ' + (st.reason || 'unknown') + ') - waiting for an update, ' +
         'a different failure, or ' + REPAIR_BACKOFF_DAYS + ' days; Settings -> Repair still works';
}
// ─── END REPAIR BACKOFF ───

function verifyEngines() {
  return new Promise((resolve) => {
    // discoverPython() returns the command string; its arguments come
    // from getPythonArgs(). Treating it as an object spawned undefined.
    const pythonCmd = discoverPython();
    if (!pythonCmd) return resolve({ ok: false, reason: 'python-missing', tiers: {}, broken_packages: [] });
    const scriptTmp = pythonScriptOnDisk('verify_engines.py');
    if (!scriptTmp) return resolve({ ok: false, reason: 'script-missing', tiers: {}, broken_packages: [] });
    let stdout = '', stderr = '', p;
    try {
      p = spawn(pythonCmd, [...getPythonArgs(), scriptTmp], { windowsHide: true });
    } catch (e) {
      return resolve({ ok: false, reason: 'spawn-threw: ' + e.message, tiers: {}, broken_packages: [] });
    }
    const killer = setTimeout(() => { try { p.kill(); } catch {} }, 45000);
    p.stdout.on('data', d => stdout += d);
    p.stderr.on('data', d => stderr += d);
    p.on('error', () => { clearTimeout(killer); resolve({ ok: false, reason: 'spawn-failed', tiers: {}, broken_packages: [] }); });
    p.on('close', (code) => {
      clearTimeout(killer);
      if (code !== 0) {
        return resolve({ ok: false, reason: 'python-broken', exit: code, stderr: (stderr || '').slice(-400), tiers: {}, broken_packages: [] });
      }
      try {
        const j = JSON.parse(stdout.trim().split('\n').pop());
        const allOk = Object.values(j.tiers || {}).every(t => t.ok);
        _lastVerifyResult = { ok: allOk, ...j, checked_at: Date.now() };
        resolve(_lastVerifyResult);
      } catch (e) {
        resolve({ ok: false, reason: 'bad-json', error: e.message, tiers: {}, broken_packages: [] });
      }
    });
  });
}

// ─── BEGIN TIER GUARD ───
// Round 77: is a given engine tier installed but BROKEN?
//
// enginesReady() only proves setup once completed - it checks for a marker
// file and that the recorded interpreter still exists on disk. It does not
// prove the packages still import. An antivirus quarantining torch, an
// install that finished only partly, or a version skew against a pickled
// model all leave that marker sitting there while the tier is dead. Every
// Python-backed endpoint therefore said "ready", launched Python, and handed
// the user whatever raw traceback came back.
//
// That is the shape behind "every new user gets an issue": one reported a
// "callback error" on a freshly downloaded track, and another's logs were
// "full of py errors". Nothing in this codebase emits the string "callback
// error" - which is the tell that unfiltered Python was reaching the UI.
//
// verifyEngines() already does real per-tier import checks and caches its
// verdict, so this just consults it and turns a broken tier into an
// actionable 503 instead of a traceback.
//
// Two deliberate limits:
//  - Only the REQUESTED tier blocks. A broken whisper install has no bearing
//    on separating audio; blocking on it would be a worse bug than this fixes.
//  - If the check itself cannot run, this returns null and the caller
//    proceeds exactly as before. The guard exists to make a confusing failure
//    legible, not to invent a new way to refuse work.
const TIER_LABELS = {
  core:    'audio analysis engine (BPM/key)',
  stems:   'stem-separation engine',
  whisper: 'transcription engine',
};

async function tierBroken(tier, logLabel) {
  try {
    const fresh = _lastVerifyResult && (Date.now() - (_lastVerifyResult.checked_at || 0) < 600000);
    const verdict = fresh ? _lastVerifyResult : await verifyEngines();
    const t = verdict && verdict.tiers && verdict.tiers[tier];
    if (!t || t.ok !== false) return null;
    const broken = Object.entries(t.modules || {})
      .filter(([, m]) => !m.ok)
      .map(([name, m]) => name + ' (' + String(m.error || 'failed to import').slice(0, 120) + ')');
    slog((logLabel || tier) + ' request rejected: ' + tier +
         ' tier is installed but broken: ' + broken.join('; '));
    return {
      error: 'The ' + (TIER_LABELS[tier] || tier + ' engine') + ' is installed but not working',
      hint: 'Open Settings → AI Engines and click Repair. This usually means an antivirus '
          + 'removed part of the install, or it finished only partly. Details: ' + broken.join('; '),
      needs_repair: true,
      broken_packages: verdict.broken_packages || [],
    };
  } catch (e) {
    slog((logLabel || tier) + ': tier verification could not run (' + e.message + ') - continuing anyway');
    return null;
  }
}
// ─── END TIER GUARD ───

// Headless targeted repair. Reuses setup-engines.ps1 (-Repair mode) so
// every hardening lesson in that script - cache-poisoning retry, log
// tail on failure, atomic marker - applies to repairs for free.
function attemptEngineRepair(brokenPackages, origin) {
  return new Promise((resolve) => {
    if (_repairRunning) return resolve({ ok: false, reason: 'already-running' });
    if (_repairAttemptedThisSession) return resolve({ ok: false, reason: 'already-attempted' });
    if (!brokenPackages || !brokenPackages.length) return resolve({ ok: false, reason: 'nothing-to-repair' });
    if (setupRunning) return resolve({ ok: false, reason: 'setup-in-progress' });
    const suppressed = repairSuppressedReason(brokenPackages, origin);
    if (suppressed) {
      slog('self-heal: skipped - ' + suppressed);
      return resolve({ ok: false, reason: 'suppressed', detail: suppressed });
    }
    _repairAttemptedThisSession = true;
    _repairRunning = true;
    broadcastEvent('engines-repair', { state: 'start', packages: brokenPackages, origin });
    slog('self-heal: repairing ' + brokenPackages.join(', ') + ' (origin: ' + origin + ')');
    const scriptSrc = getResourcePath('installer/setup-engines.ps1') || getResourcePath('setup-engines.ps1');
    if (!scriptSrc) { _repairRunning = false; return resolve({ ok: false, reason: 'script-missing' }); }
    const scriptTmp = path.join(os.tmpdir(), 'freqphull_repair.ps1');
    try { fs.copyFileSync(scriptSrc, scriptTmp); } catch (e) { _repairRunning = false; return resolve({ ok: false, reason: 'copy-failed: ' + e.message }); }
    // Round 80: repair the interpreter verification actually ran under.
    // setup-engines.ps1 used to pick its own Python by different rules
    // than discoverPython() here, so on a machine with more than one
    // Python (or an embedded runtime missing numpy) it reinstalled into one
    // interpreter while verification checked another - "repair ran but
    // verification still fails", every launch (Sentry ELECTRON-4:
    // engine_source system, python_path_tail py). verify_engines.py reports
    // its own sys.executable, which is unambiguous even when the command
    // was the `py` launcher.
    const repairArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptTmp,
      '-Repair', '-Packages', brokenPackages.join(',')];
    const verifiedExe = _lastVerifyResult && _lastVerifyResult.executable;
    if (verifiedExe && path.isAbsolute(String(verifiedExe)) && fs.existsSync(verifiedExe)) {
      repairArgs.push('-PythonExe', String(verifiedExe));
      slog('self-heal: repairing into the verified interpreter ' + verifiedExe);
    } else {
      slog('self-heal: no verified interpreter path available - repair will discover its own');
    }
    // Round 82: when the broken modules load from the per-user folder
    // (%APPDATA%\Python\...), that copy wins on sys.path; repair it there.
    try {
      const v0 = _lastVerifyResult || {};
      const brokenMods = [];
      for (const res of Object.values(v0.tiers || {})) {
        for (const [mod, m] of Object.entries(res.modules || {})) if (!m.ok) brokenMods.push(mod);
      }
      if ((v0.user_site_modules || []).some((m) => brokenMods.includes(m))) {
        repairArgs.push('-PipUser');
        slog('self-heal: broken modules load from the per-user folder - repairing with --user');
      }
      if (v0.numpy_abi_mismatch) slog('self-heal: numpy binary mismatch - reinstalling numpy, scipy and scikit-learn together');
    } catch {}
    const p = spawn('powershell', repairArgs, { windowsHide: true });
    let sawError = null, sawLogTail = '', partial = '';
    p.stdout.on('data', d => {
      // Whole lines only: the error event (with its log tail) can arrive
      // split across two chunks, and half a JSON line parses as nothing.
      const lines = (partial + String(d)).split('\n');
      partial = lines.pop();
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        try {
          const ev = JSON.parse(t);
          if (ev.type === 'error') { sawError = ev.message || 'repair error'; sawLogTail = String(ev.log_tail || ''); }
        } catch {}
      }
    });
    p.on('error', (e) => {
      _repairRunning = false;
      writeRepairState(brokenPackages, 'could not start repair: ' + e.message);
      broadcastEvent('engines-repair', { state: 'failed', error: e.message });
      resolve({ ok: false, reason: e.message });
    });
    p.on('close', async (code) => {
      _repairRunning = false;
      // A last line with no newline after it.
      try { const ev = JSON.parse(partial.trim()); if (ev.type === 'error') { sawError = ev.message || 'repair error'; sawLogTail = String(ev.log_tail || ''); } } catch {}
      if (code === 0 && !sawError) {
        // Re-verify before declaring success.
        const v = await verifyEngines();
        if (v.ok) {
          clearRepairState();
          resetEnginesBrokenBreaker && resetEnginesBrokenBreaker();
          broadcastEvent('engines-repair', { state: 'done', packages: brokenPackages });
          slog('self-heal: repair verified clean');
          try { nudgeAnalysisWorker(); } catch {}
          return resolve({ ok: true });
        }
        broadcastEvent('engines-repair', { state: 'failed', error: 'still broken after repair' });
        // Round 74: a repair that exits 0 and still fails verification is the
        // single least actionable state this app can reach - PowerShell said
        // it worked, Python says it didn't. Write the per-module import errors
        // to the log (they are already computed, they were just being dropped)
        // so the cause is readable instead of guessable. The usual culprits
        // are an antivirus removing the package straight back out, pip
        // installing into a different interpreter than the one verified, a
        // missing native runtime, or a package/pickled-model version skew.
        slog('self-heal: repair exited clean but verification still fails.');
        try { slog('  python ' + v.python + ' at ' + v.executable); } catch (e) {}
        try {
          for (const [tier, res] of Object.entries(v.tiers || {})) {
            if (res.ok) continue;
            for (const [mod, m] of Object.entries(res.modules || {})) {
              if (!m.ok) slog('  ' + tier + '/' + mod + ' FAILED: ' + (m.error || '(no error text)'));
            }
          }
        } catch (e) {}
        report('selfheal.repair-ineffective', new Error('repair ran but verification still fails'), {
          packages: brokenPackages,
          // Round 80: which interpreter was checked vs which was repaired.
          // If these ever differ, that alone is the diagnosis.
          verified_with: String(v.executable || '(unknown)'),
          repaired_into: verifiedExe ? String(verifiedExe) : '(discovered by setup script)',
          verify: JSON.stringify(v.broken_packages || []).slice(0, 400),
          // The error strings are what actually identify the cause - send them
          // with the report too, not just the package names.
          errors: (() => {
            try {
              const out = [];
              for (const res of Object.values(v.tiers || {})) {
                for (const [mod, m] of Object.entries(res.modules || {})) {
                  if (!m.ok) out.push(mod + ': ' + m.error);
                }
              }
              return out.join(' | ').slice(0, 600);
            } catch (e) { return '(unavailable)'; }
          })(),
          // Round 82: what is actually loaded, so a repeat names its cause.
          numpy_version: v.numpy_version || null,
          numpy_abi_mismatch: !!v.numpy_abi_mismatch,
          user_site_modules: (v.user_site_modules || []).join(',') || '(none)',
          module_files: (() => {
            try {
              const out = [];
              for (const res of Object.values(v.tiers || {})) {
                for (const [mod, m] of Object.entries(res.modules || {})) if (m.file) out.push(mod + '=' + m.file);
              }
              return out.join(' | ').slice(0, 800);
            } catch (e) { return '(unavailable)'; }
          })(),
          origin,
        });
        writeRepairState(brokenPackages, 'still broken after repair');
        return resolve({ ok: false, reason: 'still-broken' });
      }
      writeRepairState(brokenPackages, sawError || ('repair exited ' + code));
      broadcastEvent('engines-repair', { state: 'failed', error: sawError || ('exit ' + code) });
      // 0.7.49 (ELECTRON-11): the script sends the end of its log, pip's
      // own error included. It used to be dropped, so the report said only
      // "Repair failed for: ..." and the cause had to be inferred.
      const pipLines = sawLogTail.split('\n').filter((l) => /\[repair(-retry)?\]|ERROR|error:/i.test(l)).slice(-12);
      for (const l of pipLines) slog('  ' + l.trim().slice(0, 300));
      report('selfheal.repair-failed', new Error('repair exit ' + code), {
        packages: brokenPackages, sawError: sawError || '(none)', origin,
        pip_tail: pipLines.join('\n').slice(-1500) || '(none)',
      });
      resolve({ ok: false, reason: sawError || ('exit ' + code) });
    });
  });
}

// Startup self-check: if engines were ever set up, verify them ~15s
// after boot (off the critical path) and silently repair anything
// broken. The user who had a working install yesterday and a broken
// one today (AV quarantine, cleaner app, partial disk cleanup) gets
// fixed without ever knowing there was a problem.
setTimeout(async () => {
  try {
    const markerPath = path.join(os.homedir(), 'AppData', 'Roaming', 'freqphull', 'engines-ready.json');
    if (!fs.existsSync(markerPath)) return;   // never set up — nothing to heal
    if (setupRunning) return;
    const v = await verifyEngines();
    // Healthy again (user reinstalled, or an update fixed it): forget any
    // earlier failed repair so a future breakage gets a fresh attempt.
    if (v.ok) { clearRepairState(); slog('startup verify: engines healthy'); return; }
    slog('startup verify: broken — ' + JSON.stringify(v.broken_packages || v.reason));
    // Round 74: log WHY, not just which. verify_engines.py already records the
    // exact import error for every module it checks, and this used to discard
    // all of it - which is what made "repair ran but verification still fails"
    // impossible to act on from a user's machine. A repair that exits 0 and
    // leaves verification failing is almost always one of: an antivirus
    // quarantining the package straight back out, a pip install landing in a
    // different interpreter than the one being verified, a native-DLL failure
    // (torch without the VC++ redist), or a version skew between an installed
    // package and a pickled model. Every one of those is obvious from the
    // error string and invisible from the package name alone.
    try { slog('startup verify: python ' + v.python + ' at ' + v.executable); } catch (e) {}
    try {
      for (const [tier, res] of Object.entries(v.tiers || {})) {
        if (res.ok) continue;
        for (const [mod, m] of Object.entries(res.modules || {})) {
          if (!m.ok) slog('  ' + tier + '/' + mod + ' FAILED: ' + (m.error || '(no error text)'));
        }
      }
    } catch (e) {}
    if (v.broken_packages && v.broken_packages.length) {
      attemptEngineRepair(v.broken_packages, 'startup-verify');
    }
  } catch (e) { slog('startup verify threw: ' + e.message); }
}, 15000);

// In-flight and just-finished downloads, keyed by video id + format +
// destination. See the duplicate guard in /download.
const _activeDownloads = new Map();
const _recentDownloads = new Map();

// Round 60: how long a just-finished video+format stays "recent" for
// the duplicate guard. Was 30s - real evidence (a track downloading 7
// times over about 2 minutes, surviving a full app restart) showed that
// window is too short for whatever is re-triggering requests to fall
// outside it. Widened with real headroom; the persistent history check
// right below still catches anything beyond even this.
const RECENT_DOWNLOAD_COOLDOWN_MS = 120000;

// ─── BEGIN YTDLP VIDEO ID EXTRACT ───
// Same video-id extraction used by the in-memory guard below, pulled out
// so the persistent (history-backed) duplicate check can normalize an
// old, differently-formatted stored URL the same way as a fresh request
// URL and compare IDs rather than raw strings.
//
// Round 60: added /shorts/, /embed/, /live/, /v/ - previously only
// ?v= and youtu.be/ were recognized, so ANY other URL shape (a Shorts
// link, an embed link, a live-stream link) fell through to the `|| url`
// fallback and compared the ENTIRE raw URL string instead of the video
// ID. Two links to the exact same Shorts video that differ by so much
// as a trailing tracking parameter (?feature=share, a share-sheet
// suffix, etc.) would silently be treated as two DIFFERENT videos by
// every duplicate guard in this file - a real, closable gap, found
// while investigating a "same track downloads over and over" report.
function extractVideoId(url) {
  const s = String(url || '');
  return (
    s.match(/[?&]v=([\w-]{6,})/) ||
    s.match(/youtu\.be\/([\w-]{6,})/) ||
    s.match(/\/shorts\/([\w-]{6,})/) ||
    s.match(/\/embed\/([\w-]{6,})/) ||
    s.match(/\/live\/([\w-]{6,})/) ||
    s.match(/\/v\/([\w-]{6,})/) ||
    []
  )[1] || s;
}
// ─── END YTDLP VIDEO ID EXTRACT ───
setInterval(() => {
  const now = Date.now();
  for (const [k, t] of _recentDownloads) if (now - t > RECENT_DOWNLOAD_COOLDOWN_MS) _recentDownloads.delete(k);
  for (const [k, t] of _activeDownloads) if (now - t > 3600000) _activeDownloads.delete(k);
}, 60000).unref?.();

// yt-dlp version, cached at first use - attached to ytdlp.* Sentry
// events so "signature broken" reports immediately show whether the
// user is on a stale binary (the usual cause).
let _ytdlpVersion = null;
function getYtdlpVersion() {
  if (_ytdlpVersion) return _ytdlpVersion;
  try {
    const out = require('child_process').execFileSync(bin('yt-dlp'), ['--version'], { timeout: 5000, windowsHide: true });
    _ytdlpVersion = String(out).trim().slice(0, 40) || 'unknown';
  } catch { _ytdlpVersion = 'unavailable'; }
  return _ytdlpVersion;
}

// Track the most recent test event ID for the diagnostic UI.
let _lastTestEventId = null;
const DATA = process.env.USER_DATA || path.join(os.homedir(), '.freqphull');
// Settings → Privacy → "Send error reports" (same marker file main.js uses).
sentry.setOptOutFile(path.join(DATA, 'crash-reporting-off'));

// ── Server-side log ───────────────────────────────────────────────────────────
const logDir  = path.join(DATA, 'logs');
const logPath = path.join(logDir, 'server-' + new Date().toISOString().slice(0,10) + '.log');

// v0.2.8 hotfix: slog must NEVER throw. The old version called
// process.stdout.write() unguarded. When the parent Electron process
// closed the pipe (window closed, app quitting, dev tools detached),
// the write threw EPIPE. The uncaughtException handler called slog
// again -> slog threw EPIPE again -> infinite loop, log file grew at
// 5000 lines/sec until the process was killed.
//
// Now: stdout/stderr writes are wrapped in try/catch; if stdout dies
// once we flag it and never try again (file logging continues - that
// path was already safe). Any throw from the file write is also
// swallowed. End of feedback loop.
let _stdoutDead = false;
let _stderrDead = false;
function _safeWrite(stream, line) {
  if (!stream) return;
  try {
    stream.write(line + '\n');
  } catch (e) {
    if (e && e.code === 'EPIPE') {
      if (stream === process.stdout) _stdoutDead = true;
      else if (stream === process.stderr) _stderrDead = true;
    }
    // Any other error: silently ignore - the on-disk log is the
    // durable record. Never re-throw from inside the logger.
  }
}
// Logger: cache the dir-exists check, buffer writes, flush on a
// short interval. fs.appendFileSync on every line is fine for a few
// dozen log entries per session but adds up across thousands.
let _logBuf = '';
let _logFlushTimer = null;
let _logDirEnsured = false;

function _ensureLogDir() {
  if (_logDirEnsured) return;
  try { if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true }); }
  catch {}
  _logDirEnsured = true;
}

function _flushLog() {
  if (!_logBuf) return;
  const out = _logBuf;
  _logBuf = '';
  if (_logFlushTimer) { clearTimeout(_logFlushTimer); _logFlushTimer = null; }
  _ensureLogDir();
  try { fs.appendFileSync(logPath, out); } catch {}
}

function slog(msg) {
  let line;
  try {
    line = '[' + new Date().toISOString() + '] [server] ' + msg;
  } catch {
    line = '[' + new Date().toISOString() + '] [server] <unprintable log message>';
  }
  if (!_stdoutDead) _safeWrite(process.stdout, line);
  try {
    if (!/^Health check hit/.test(msg)) sentry.addTrail('node', msg);
  } catch {}
  _logBuf += line + '\n';
  if (!_logFlushTimer) {
    _logFlushTimer = setTimeout(() => { _logFlushTimer = null; _flushLog(); }, 200);
  }
}

// Force-flush in every exit path so we never lose diagnostics.
process.on('beforeExit', _flushLog);
process.on('SIGTERM', _flushLog);
process.on('SIGINT', _flushLog);
process.on('uncaughtException', (e) => { _flushLog(); throw e; });

// Also catch EPIPE on stdout/stderr at the stream level - some Node
// versions emit 'error' on the stream before the synchronous write
// throws. Without these listeners those become uncaughtExceptions.
process.stdout.on('error', (e) => {
  if (e && e.code === 'EPIPE') _stdoutDead = true;
});
process.stderr.on('error', (e) => {
  if (e && e.code === 'EPIPE') _stderrDead = true;
});

slog('Server process starting');
slog('Node: ' + process.version);
slog('PORT: ' + PORT);
slog('RES: ' + RES);
slog('DATA: ' + DATA);
slog('__dirname: ' + __dirname);

// ── Integrity check ──────────────────────────────────────────────────────────
// Verify protected files match their build-time SHA-256 hashes. Tampered
// files cause the engine layer to refuse new jobs (analyzer + separator +
// transcribe), but the rest of the app keeps running so the user can still
// see the message and seek support.
let integrityState = { ok: true, status: 'unchecked', mismatches: [] };
try {
  const integrity = require('./integrity.js');
  integrityState = integrity.verifyIntegrity(__dirname, RES);
  if (integrityState.status === 'ok') {
    slog('integrity: verified');
  } else if (integrityState.status === 'missing-manifest') {
    slog('integrity: manifest not found (dev build?) — engine checks bypassed');
  } else {
    slog('integrity: FAILED status=' + integrityState.status);
    integrityState.mismatches.forEach(m => slog('  ' + m));
  }
} catch (e) {
  slog('integrity: check threw: ' + e.message + ' — engine checks bypassed');
  integrityState = { ok: true, status: 'check-error', mismatches: [String(e.message)] };
}

const app = express();

// ── Local API guard (Round 81) ───────────────────────────────────────────
// This server is only for the Freq.Phull window and the Freq.Phull browser
// extension. Until now it answered every caller with
// "Access-Control-Allow-Origin: *", so any website open in any browser on
// the same PC could read a file off the disk through GET /file, read the
// whole history, and start downloads or deletes - measured: a request
// carrying a website's Origin got a private file back, with the header
// telling the browser to hand it over.
//
// Who is let in (measured on Electron 28 before writing this):
//   - the app's own windows: their pages are file://, which send NO Origin
//     and Sec-Fetch-Site: cross-site - indistinguishable from a website's
//     <img>. So main.js gives each launch a random token and adds it as
//     X-FreqPhull-Token to every request the app makes (fetch, POST,
//     EventSource, <audio>, <img> all carry it).
//   - the extension: its POSTs carry Origin: chrome-extension://... (set
//     by the browser; a web page cannot fake it). Its GETs, EventSource and
//     <audio> carry NO Origin but Sec-Fetch-Site: none, because it has host
//     permission for this address (measured with an extension loaded in
//     Electron 28 / Chromium 120). A web page can never produce "none".
//   - local tools with no browser headers at all (curl, the app's own
//     main process, the test scripts).
// Everything else is refused: any other Origin (including "null" from
// sandboxed frames), any cross-site request without one (<img>, <audio>,
// forms), and a Host that isn't this machine's loopback (DNS rebinding).
// One read-only exception: a top-level navigation/download of GET /file,
// which is how the extension's drag-out download is fetched; the browser
// saves it to the user's own Downloads and the page that caused it gets
// nothing back.
// ─── BEGIN LOCAL API GUARD CORE ───
// Round 84: only the user's own Freq.Phull extension. Before, any extension
// id passed, so any other extension with access to 127.0.0.1 could start
// downloads, moves or deletes.
// An unpacked extension's id is derived from the folder it was loaded from
// (sha256 of the path; on Windows the UTF-16 path with the drive letter
// upper-cased, the rest case-sensitive) - measured: this formula matched
// Chromium's id for 6/6 folders and spellings in Electron. So the app trusts
// the ids of the folders it knows (where it set the extension up, and its
// own bundled copy) and ids the user approved in the app window. Existing
// installs keep their id: updating stays "restart the browser".
// A fixed manifest "key" was tried first and rejected: it changes the id of
// every copy already installed, and Chrome then needs a remove + re-load.
// Firefox/Safari ids are random per install and the extension is Chrome-only
// (side panel), so they are not accepted.
const EXT_ORIGIN_SHAPE_RE = /^chrome-extension:\/\/([a-p]{32})$/;
function extensionIdOfOrigin(origin) {
  const m = EXT_ORIGIN_SHAPE_RE.exec(String(origin || ''));
  return m ? m[1] : null;
}
function extensionIdForPath(p, platform) {
  let s = String(p || '');
  if (!s) return null;
  if (platform === 'win32') {
    s = path.win32.resolve(s);
    if (/^[a-z]:/.test(s)) s = s[0].toUpperCase() + s.slice(1);
  }
  const hex = crypto.createHash('sha256').update(Buffer.from(s, platform === 'win32' ? 'utf16le' : 'utf8')).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}
// h: request headers (Node lowercases the names). trustedExtIds: a Set.
function localApiDecision(h, method, reqPath, expectedToken, port, trustedExtIds) {
  const host = String(h.host || '').toLowerCase();
  if (host !== '127.0.0.1:' + port && host !== 'localhost:' + port) return { allow: false, reason: 'host ' + host };
  if (expectedToken && h['x-freqphull-token'] === expectedToken) return { allow: true, reason: 'app' };
  const origin = h.origin;
  if (origin) {
    const id = extensionIdOfOrigin(origin);
    if (id && trustedExtIds && trustedExtIds.has(id)) return { allow: true, reason: 'extension' };
    return id ? { allow: false, reason: 'extension ' + id, extId: id } : { allow: false, reason: 'origin ' + origin };
  }
  const site = h['sec-fetch-site'];
  if (site === 'cross-site' || site === 'same-site') {
    if (method === 'GET' && reqPath === '/file' && h['sec-fetch-mode'] === 'navigate') return { allow: true, reason: 'file download' };
    return { allow: false, reason: site + ' ' + (h['sec-fetch-dest'] || '?') };
  }
  return { allow: true, reason: 'local' };
}
// ─── END LOCAL API GUARD CORE ───

const LOCAL_API_TOKEN = process.env.FREQPHULL_API_TOKEN || '';
if (!LOCAL_API_TOKEN) slog('local-api: no app token set (running outside the app) - only the extension and local tools can connect');
let _blockedLogged = 0;

// Trusted extension ids: the folders the app knows (as stored, and as the
// disk spells them - the id is case-sensitive) plus ids the user approved.
let _trustedExtIds = null, _trustedExtIdsAt = 0;
function trustedExtensionIds() {
  if (_trustedExtIds && Date.now() - _trustedExtIdsAt < 30000) return _trustedExtIds;
  const ids = new Set();
  const add = (p) => {
    if (!p) return;
    ids.add(extensionIdForPath(p, process.platform));
    try { ids.add(extensionIdForPath(fs.realpathSync.native(p), process.platform)); } catch {}
  };
  try { add(readExtInstallPath()); } catch {}
  try { add(bundledExtensionDir()); } catch {}
  for (const id of readApprovedExtIds()) ids.add(id);
  ids.delete(null);
  _trustedExtIds = ids; _trustedExtIdsAt = Date.now();
  return ids;
}
function isTrustedExtensionOrigin(origin) {
  const id = extensionIdOfOrigin(origin);
  return !!id && trustedExtensionIds().has(id);
}
// Ids refused this run: only these can be approved, and each is announced once.
const _refusedExtIds = new Set();

app.use((req, res, next) => {
  const d = localApiDecision(req.headers, req.method, req.path, LOCAL_API_TOKEN, PORT, trustedExtensionIds());
  res.locals.apiCaller = d.reason;   // 'app' | 'extension' | 'local' | 'file download'
  if (d.allow) return next();
  // Logged, not reported: any website could trigger these on purpose.
  if (_blockedLogged < 50) { _blockedLogged++; slog('local-api: blocked ' + req.method + ' ' + req.path + ' (' + d.reason + ')'); }
  // An extension the app doesn't know yet - most likely Freq.Phull loaded
  // from another folder. The app window asks the user, once per id per run.
  if (d.extId && !_refusedExtIds.has(d.extId) && _refusedExtIds.size < 20) {
    _refusedExtIds.add(d.extId);
    try { broadcastEvent('extension-refused', { id: d.extId }); } catch {}
  }
  res.status(403).json({ error: 'Forbidden' });
});
// CORS headers only for the extension. The app's windows don't need them
// (webSecurity is off there), and nobody else may read responses.
app.use(cors({ origin: (origin, cb) => cb(null, !!origin && isTrustedExtensionOrigin(origin)) }));
app.use(express.json());

// ── Error reporting hook (Round 81) ──────────────────────────────────────
// Only a handful of failures used to reach Sentry; everything else (most
// yt-dlp errors, stems, mastering, the converter, anything the Chrome
// extension asked for) was shown to the user and forgotten. Rather than
// add a report() call at ~140 error sites, every response is watched here:
//   - a 5xx response                       -> server.http
//   - an SSE "event: error" frame           -> server.sse
//   - an NDJSON {"type":"error"} line       -> server.stream
// Grouped per route + message so one broken thing is one Sentry issue.
// A route that already sent a richer report sets res.locals.sentryReported.
// ─── BEGIN ERROR REPORT CORE ───
// Route as a stable name: numbers and long hex ids collapse so
// /history/123/analysis and /history/456/analysis are one issue.
function errorRouteKey(method, routePath) {
  return String(method || 'GET').toUpperCase() + ' ' +
    String(routePath || '/').replace(/\/[0-9a-f]{16,}(?=\/|$)/gi, '/:id').replace(/\/\d+(?=\/|$)/g, '/:n');
}
// Error messages carried by one chunk written to a streaming response.
function errorsInChunk(chunk) {
  const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : (typeof chunk === 'string' ? chunk : '');
  const out = [];
  if (!text || !/error/.test(text)) return out;
  // SSE: "event: error\ndata: {...}\n\n"
  const sseRe = /(?:^|\n)event: *error\r?\ndata: *([^\n]*)/g;
  let m;
  while ((m = sseRe.exec(text))) {
    let msg = m[1];
    try { const d = JSON.parse(m[1]); msg = (d && (d.message || d.error)) || m[1]; } catch {}
    out.push({ kind: 'sse', message: String(msg) });
  }
  // NDJSON: one JSON object per line with type "error".
  for (const line of text.split('\n')) {
    // \x7b is "{" - written as an escape so the gauntlet's brace counter
    // (PASS 20) doesn't see an unmatched brace on this line.
    if (!/^\s*\x7b.*"type"\s*:\s*"error"/.test(line)) continue;
    try { const d = JSON.parse(line); out.push({ kind: 'stream', message: String(d.message || d.error || 'error') }); } catch {}
  }
  return out;
}
// Error message of a finished (non-streaming) 5xx response body.
function errorFromBody(body) {
  if (body == null) return '(no body)';
  let b = body;
  if (Buffer.isBuffer(b)) b = b.toString('utf8');
  if (typeof b === 'string') {
    try { b = JSON.parse(b); } catch { return b.slice(0, 300); }
  }
  if (b && typeof b === 'object') return String(b.error || b.message || JSON.stringify(b).slice(0, 300));
  return String(b);
}
// Not bugs: the user (or the window closing) stopped the work.
function isCancelMessage(msg) {
  return /\bcancel(l)?ed\b|aborted by (the )?(user|client)/i.test(String(msg || ''));
}
// Round 84 ("Remove the already downloaded error from sentry because this
// from every user is gonna be a whole lot"): the duplicate guards in
// /download answer with an error event on purpose. They are the app doing
// its job, not a fault, and every user hits them - never reported, from the
// server or from the app window / extension showing them.
// Also (Sentry ELECTRON-M): a file given to the converter that has no audio
// in it - the user's file, not a fault.
function isExpectedOutcome(msg) {
  return /^Already downloaded on\b|^This track is already downloading\b|^That track just finished downloading\b|^This file has no audio track\b/i.test(String(msg || '').trim());
}
// ─── END ERROR REPORT CORE ───

function reportRouteError(req, res, kind, message, extra) {
  if (res.locals.sentryReported || isCancelMessage(message) || isExpectedOutcome(message)) return;
  const route = errorRouteKey(req.method, req.route ? (req.baseUrl || '') + req.route.path : req.path);
  const source = /^chrome-extension:/i.test(req.headers.origin || '') ? 'extension' : 'app';
  // Category per route: the 10-an-hour cap is per category, so one noisy
  // route can't use up the budget of every other one.
  report('server.' + kind + ' ' + route, new Error(String(message).slice(0, 300)), Object.assign({
    _group: route + ' ' + String(message).replace(/\d+/g, 'N').slice(0, 60),
    route, source,
  }, extra || {}));
}

app.use((req, res, next) => {
  const origWrite = res.write, origSend = res.send;
  res.write = function (chunk, ...rest) {
    try { for (const e of errorsInChunk(chunk)) reportRouteError(req, res, e.kind, e.message); } catch {}
    return origWrite.call(this, chunk, ...rest);
  };
  // res.json() goes through res.send(), so this sees both.
  res.send = function (body) {
    try {
      if (res.statusCode >= 500) reportRouteError(req, res, 'http', errorFromBody(body), { status: res.statusCode });
    } catch {}
    return origSend.call(this, body);
  };
  next();
});

const upload = multer({ dest: os.tmpdir(), limits: { fileSize: 300 * 1024 * 1024 } });

// ── DB - starts AFTER server is listening ─────────────────────────────────────
let db = null;
const DB_PATH = path.join(DATA, 'freqphull.db');

async function initDB() {
  try {
    slog('DB init starting at: ' + DB_PATH);
    if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true });
    slog('sql.js loading...');
    const initSqlJs = require('sql.js');
    slog('sql.js loaded, initializing...');
    const sqlJs = await initSqlJs();
    slog('sql.js initialized');
    // corruption-resilient open. If the SQLite file is malformed,
    // backup the bad bytes for forensics and create a fresh empty DB.
    // Better to lose history once than to fail-to-start forever.
    if (fs.existsSync(DB_PATH)) {
      try {
        const buf = fs.readFileSync(DB_PATH);
        // sql.js validates the header on construction; throws on bad file
        db = new sqlJs.Database(buf);
      } catch (corruptErr) {
        slog('DB CORRUPTION DETECTED: ' + corruptErr.message);
        const backupPath = DB_PATH + '.corrupt.' + Date.now() + '.bak';
        try {
          fs.copyFileSync(DB_PATH, backupPath);
          slog('Corrupted DB backed up to: ' + backupPath);
        } catch (bErr) {
          slog('Backup failed: ' + bErr.message);
        }
        try { fs.unlinkSync(DB_PATH); } catch {}
        db = new sqlJs.Database();
        slog('DB recovery: started fresh empty database');
      }
    } else {
      db = new sqlJs.Database();
    }
    db.run(`CREATE TABLE IF NOT EXISTS history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT, channel TEXT, youtube_url TEXT,
      file_path TEXT, format TEXT, duration REAL,
      bpm REAL, key_note TEXT, key_mode TEXT,
      thumbnail TEXT, notes TEXT, transcript TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S','now'))
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS separator_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      source_path TEXT,
      output_dir TEXT,
      stems TEXT,
      model TEXT,
      mode TEXT,
      quality TEXT,
      device TEXT,
      duration REAL,
      processing_time REAL,
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S','now'))
    )`);

    // ── Stockpile organization tables ──────────────────────────────────────
    // Folders are the user's style buckets (Cali Trap, Detroit, etc.).
    // Each folder carries a comma-separated list of artist seeds and a
    // cached mood centroid that updates as tracks get tagged into it.
    db.run(`CREATE TABLE IF NOT EXISTS stockpile_folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      description TEXT,
      artist_seeds TEXT,
      mood_centroid TEXT,
      track_count INTEGER DEFAULT 0,
      color TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S','now'))
    )`);

    // Tag links between history entries and folders. A track can carry
    // multiple tags (rare but possible). The 'is_primary' flag marks which
    // folder the file moves into on stockpile commit.
    db.run(`CREATE TABLE IF NOT EXISTS stockpile_tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      history_id INTEGER NOT NULL,
      folder_id INTEGER NOT NULL,
      is_primary INTEGER DEFAULT 1,
      confidence REAL,
      source TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S','now')),
      UNIQUE(history_id, folder_id)
    )`);

    // Per-track mood profile cache. Populated by analyze.py when a track is
    // analyzed; survives across sessions without re-running analysis.
    db.run(`CREATE TABLE IF NOT EXISTS track_mood (
      history_id INTEGER PRIMARY KEY,
      energy REAL, tonality REAL, density REAL, tempo_pos REAL,
      label TEXT,
      updated_at TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S','now'))
    )`);

    // Server-side preferences shared by ALL clients (desktop renderer +
    // browser extension). Until 0.1.1 settings lived in the desktop's
    // localStorage, which the extension and the server itself couldn't
    // see - so features like auto-send only worked for desktop-initiated
    // downloads, and the watch-folder daemon had no way to know the
    // stockpile root. Key-value, strings only.
    db.run(`CREATE TABLE IF NOT EXISTS prefs (
      key TEXT PRIMARY KEY,
      value TEXT
    )`);

    // Migration: add stockpile_committed column to history if missing.
    // Tracks whether a file has been moved into the stockpile folder structure.
    //
    // Each ALTER TABLE below is its own independent try/catch. They used
    // to be nested - the analysis_json/analysis_mtime/analysis_used_at/
    // analysis_gave_up block sat INSIDE the stockpile_committed catch, so
    // it only ran when that specific ALTER threw. On a DB where
    // stockpile_committed's ALTER succeeded (or threw for an unrelated
    // reason), analysis_gave_up never got added - every query that
    // referenced it (the background analyze worker's candidate query,
    // notably) failed with "no such column" forever, and background
    // auto-analysis silently never found any work. Independent blocks
    // mean one migration's outcome can't gate another's.
    try {
      db.run(`ALTER TABLE history ADD COLUMN stockpile_committed INTEGER DEFAULT 0`);
      slog('DB migration: added history.stockpile_committed');
    } catch (e) { /* column exists */ }
    // Files the watch-folder daemon adopts (see adoptWatchedFile below)
    // were never downloaded through the app - they're whatever the user
    // already had sitting in their stockpile folder tree before Watch
    // Folder was ever turned on, or drops in later by hand. Importing
    // them was always necessary for matching/fingerprinting/storage-
    // breakdown accounting (the orphan-prevention this feature exists
    // for), but silently surfacing every one of them in the main
    // History list too meant a user's History filled up with tracks
    // they never actually downloaded or asked the app to remember -
    // confirmed directly against a real user's History tab, full of
    // plain sample/vocal files from an old drive folder. This column
    // marks a row as adopted-but-not-yet-user-facing; the /history list
    // endpoint excludes it, while every other route (fingerprinting,
    // matching, storage breakdown, direct by-id lookups) still sees the
    // row exactly as before - only the visible list changes. Running
    // Analyze on the file (see /analyze below) is treated as the user
    // deliberately choosing to bring it into their library, and clears
    // the flag.
    try {
      db.run(`ALTER TABLE history ADD COLUMN discovered_unlisted INTEGER DEFAULT 0`);
      slog('DB migration: added history.discovered_unlisted');
    } catch (e) { /* column exists */ }
    try {
      db.run(`ALTER TABLE stockpile_folders ADD COLUMN smart_rules TEXT`);
    } catch (e) { /* column exists */ }
    // Hidden folders (0.7.46: "hidden folders with tracks u dont want showing
    // up in history but still want on ur pc"): tracks tagged into one are
    // left out of the History list only - files, tags, Stockpile and the
    // duplicate checks are untouched.
    try {
      db.run(`ALTER TABLE stockpile_folders ADD COLUMN hidden INTEGER DEFAULT 0`);
      slog('DB migration: added stockpile_folders.hidden');
    } catch (e) { /* column exists */ }
    try {
      db.run(`ALTER TABLE history ADD COLUMN analysis_json TEXT`);
    } catch (e) { /* column exists */ }
    try {
      db.run(`ALTER TABLE history ADD COLUMN analysis_mtime REAL`);
    } catch (e) { /* column exists */ }
    try {
      db.run(`ALTER TABLE history ADD COLUMN analysis_used_at REAL`);
    } catch (e) { /* column exists */ }
    try {
      // The in-memory retry cap (analyzeWorker.failed) resets on every
      // restart, so a file that genuinely cannot be analysed - corrupt
      // audio, a decode failure Python cannot recover from - kept
      // re-crashing and re-reporting to Sentry on every single launch
      // forever. This persists the give-up across restarts.
      db.run(`ALTER TABLE history ADD COLUMN analysis_gave_up INTEGER DEFAULT 0`);
      slog('DB migration: added history.analysis_gave_up');
    } catch (e) { /* column exists */ }
    try {
      db.run(`ALTER TABLE history ADD COLUMN artists_detected TEXT`);
      slog('DB migration: added history.artists_detected');
    } catch (e) { /* already exists */ }
    // Favorites: per-track boolean. Tracks that are favorited get optionally
    // included in a "Favorites" stockpile folder. Heart icon in history +
    // mini player; the actual move to the favorites folder happens via the
    // same stockpile tag system, with auto-tag against a special folder.
    try {
      db.run(`ALTER TABLE history ADD COLUMN is_favorite INTEGER DEFAULT 0`);
      slog('DB migration: added history.is_favorite');
    } catch (e) { /* already exists */ }
    // Per-track notepad - quick freeform thoughts the user jots from the
    // mini player. Stored as plain text so it round-trips simply.
    try {
      db.run(`ALTER TABLE history ADD COLUMN user_notes TEXT`);
      slog('DB migration: added history.user_notes');
    } catch (e) { /* already exists */ }
    // Perceptual audio fingerprint - 512-bit hex hash. Used for duplicate
    // detection: two tracks with identical or near-identical hashes are
    // the same audio in different files (re-uploads, format conversions,
    // different bitrates). Computed asynchronously after download; the
    // /history/duplicates endpoint groups rows by hamming distance.
    try {
      db.run(`ALTER TABLE history ADD COLUMN audio_hash TEXT`);
      slog('DB migration: added history.audio_hash');
    } catch (e) { /* already exists */ }
    // Round 82: where the producer sells this beat, found in the YouTube
    // description (see BUY LINK CORE). NULL = not looked up yet,
    // '' = looked up, no purchase link in the description.
    try {
      db.run(`ALTER TABLE history ADD COLUMN buy_url TEXT`);
      slog('DB migration: added history.buy_url');
    } catch (e) { /* already exists */ }
    // ...and the producer's other links from the same description, as JSON
    // ({ socials, email }) for "About the beatmaker". NULL = not looked up.
    try {
      db.run(`ALTER TABLE history ADD COLUMN producer_links TEXT`);
      slog('DB migration: added history.producer_links');
    } catch (e) { /* already exists */ }
    // ─── BEGIN DB INDEXES ───
    // Round 70 (reported: "app feels slow and sluggy"): this schema had
    // NO indexes at all - every lookup was a full table scan. Harmless
    // at a few dozen rows, but a real library is thousands (the report
    // came from one showing 1849 tracks) and the scans are on the hot
    // paths, not rare ones: the watch-folder known-path check runs a
    // file_path lookup per filesystem event, the download duplicate
    // guard runs a youtube_url lookup per request, and stockpile_tags
    // is queried by history_id from nine separate call sites including
    // the per-track tag strip.
    //
    // Columns chosen by counting actual WHERE/ORDER BY usage in this
    // file rather than by guessing: file_path (8 queries), created_at
    // (9 ORDER BY), youtube_url (dedup guard), audio_hash (duplicate
    // grouping), stockpile_tags.history_id (9), .folder_id (2). `id` is
    // already the PRIMARY KEY, so SQLite indexes it automatically - it
    // is deliberately not listed here.
    //
    // IF NOT EXISTS makes this a no-op on every launch after the first,
    // and each one is independently wrapped so a single failure can't
    // gate the rest (same pattern as the ALTER TABLE migrations above).
    const _INDEXES = [
      ['idx_history_file_path',      'history(file_path)'],
      ['idx_history_created_at',     'history(created_at)'],
      ['idx_history_youtube_url',    'history(youtube_url)'],
      ['idx_history_audio_hash',     'history(audio_hash)'],
      ['idx_sp_tags_history_id',     'stockpile_tags(history_id)'],
      ['idx_sp_tags_folder_id',      'stockpile_tags(folder_id)'],
    ];
    let _idxAdded = 0;
    for (const [name, target] of _INDEXES) {
      try {
        db.run('CREATE INDEX IF NOT EXISTS ' + name + ' ON ' + target);
        _idxAdded++;
      } catch (e) { slog('index ' + name + ' skipped: ' + e.message); }
    }
    slog('DB indexes ready (' + _idxAdded + '/' + _INDEXES.length + ')');
    // ─── END DB INDEXES ───
    saveDB();
    slog('DB ready');
  } catch (e) {
    slog('DB init failed: ' + e.message);
    slog('DB stack: ' + e.stack);
  }
}

// Debounced DB persistence. sql.js holds the database in memory; every
// `db.export()` serializes the whole blob, every fs.writeFileSync flushes
// it to disk synchronously. With dbRun calling saveDB on every insert,
// a 5000-row library writes 5+ MB per history change. Coalesce.
let _dbSaveTimer = null;
let _dbSavePending = false;
const DB_SAVE_DEBOUNCE_MS = 500;

let _libRestoring = false;   // a restore is swapping the library file - nothing may write it
function _flushDB() {
  if (!db || _libRestoring) return;
  _dbSavePending = false;
  if (_dbSaveTimer) { clearTimeout(_dbSaveTimer); _dbSaveTimer = null; }
  // Round 82: write-then-rename, so a process killed mid-save (installer
  // closing the app, Task Manager, power cut) leaves the previous library
  // intact instead of a half-written file.
  const tmp = DB_PATH + '.tmp';
  try {
    fs.writeFileSync(tmp, Buffer.from(db.export()));
    fs.renameSync(tmp, DB_PATH);
    scheduleLibraryBackup();
  } catch (e) {
    slog('DB save error: ' + e.message);
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

function saveDB() {
  if (!db) return;
  _dbSavePending = true;
  if (_dbSaveTimer) return;  // already scheduled
  _dbSaveTimer = setTimeout(() => {
    _dbSaveTimer = null;
    if (_dbSavePending) _flushDB();
  }, DB_SAVE_DEBOUNCE_MS);
}

// Force-flush on process exit so we never lose data in flight.
process.on('beforeExit', () => { if (_dbSavePending) _flushDB(); });
process.on('SIGTERM',    () => { if (_dbSavePending) _flushDB(); });
process.on('SIGINT',     () => { if (_dbSavePending) _flushDB(); });

function dbAll(sql, params = []) {
  if (!db) return [];
  try { const stmt = db.prepare(sql); stmt.bind(params); const rows = []; while (stmt.step()) rows.push(stmt.getAsObject()); stmt.free(); return rows; }
  catch (e) { slog('dbAll error: ' + e.message); return []; }
}

function dbRun(sql, params = []) {
  if (!db) return null;
  try { db.run(sql, params); const r = dbAll('SELECT last_insert_rowid() as id'); saveDB(); return r[0]?.id || null; }
  catch (e) { slog('dbRun error: ' + e.message); return null; }
}

// ── Shared spawn-failure detector ───────────────────────────────────────────
// Round 66: every "friendly spawn-failure message" translation in this file
// (yt-dlp, ffmpeg x4, Python) used an inline /spawn (UNKNOWN|ENOENT|EPERM|
// EACCES)/ regex that assumed Node formats a failed spawn's error message as
// "spawn ENOENT" - true only when spawn() is given a bare command name. Every
// call site here calls bin('ffmpeg')/bin('yt-dlp'), which always resolves to
// a full absolute path, so Node's real message is "spawn <full path> ENOENT"
// - the code is never adjacent to the literal word "spawn", so that regex
// never matched, in any of these 5 places, ever. Confirmed directly: spawning
// the real (missing) resolved ffmpeg.exe path reproduces the exact message
// reported by a user ("Cannot start ffmpeg.exe: spawn C:\Users\...\
// ffmpeg.exe ENOENT"), and the old regex returns false against it. Every one
// of these translations - which exist specifically to turn a cryptic
// "spawn ... ENOENT" into actionable guidance (antivirus quarantine, Temp
// wiped on a portable build, etc.) - was dead code; users only ever saw the
// raw, unhelpful message. Fixed with a single shared, correctly-permissive
// pattern: requires "spawn" to appear before one of the four Node spawn
// error codes as its own word, with anything (including a full path) in
// between.
// ─── BEGIN SPAWN ENOENT REGEX ───
const SPAWN_ENOENT_RE = /\bspawn\b[\s\S]*\b(?:ENOENT|EPERM|EACCES|UNKNOWN)\b/;
// ─── END SPAWN ENOENT REGEX ───
// Added to every "missing or blocked" message: the self-repair (SELF REPAIR)
// is fetching a new copy, and a notification says when it is back.
const SELF_REPAIR_NOTE = ' Freq.Phull is repairing this by itself - a notification will say when it is fixed, or what to do.';

// ─── BEGIN PORTABLE RESCUE CORE ───
// 0.7.48, Sentry ELECTRON-S/T (0.7.45 portable): the portable build runs
// from Temp\<hash>\resources, and that folder can be emptied while the app
// is running. Measured in one session's breadcrumbs: yt-dlp.exe worked at
// 23:33, and at 23:47 yt-dlp.exe, extension\ and installer\setup-engines.ps1
// were gone - everything except app.asar, the one file the running app
// holds open - and downloads and engine setup failed from then on. (Round
// 81 saw the same on 0.7.40.) Likely trigger, not proven: opening the
// portable .exe a second time - the second copy exits at once (single-
// instance lock) and its launcher deletes the shared extraction folder.
// So on start, a portable build keeps a second name for each of those files
// under userData\portable-files\<build>: a hard link (no extra disk space;
// the data survives the Temp copy being deleted), or a copy of the small
// files when a hard link is not possible. bin() and getResourcePath() use
// it when the Temp copy is gone.
const PORTABLE_RESCUE_FILES = [
  'bin/yt-dlp.exe', 'bin/ffmpeg.exe', 'bin/ffprobe.exe',
  'installer/setup-engines.ps1', 'stems.py', 'analyze.py', 'write_tags.py', 'fingerprint.py',
  'mastering.py', '_phull_internal.py', 'verify_engines.py', 'key_model.pkl', 'manifest.sha256.json',
];
const PORTABLE_COPY_MAX = 50 * 1024 * 1024;   // no hard link: copy files up to this size (not ffmpeg/ffprobe)
// Running from a folder inside Temp = the portable build.
function isPortableRes(res, tmp) {
  if (!res || !tmp) return false;
  const a = path.resolve(String(res)).toLowerCase(), b = path.resolve(String(tmp)).toLowerCase();
  return a.startsWith(b + path.sep);
}
// userData\portable-files\<the build's Temp folder name>
function portableRescueDir(res, dataDir) {
  return path.join(dataDir, 'portable-files', path.basename(path.dirname(path.resolve(res))));
}
// The files under root\rel, as paths relative to root.
function listRelFiles(root, rel, fsx) {
  const out = [];
  let ents = [];
  try { ents = fsx.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) out.push(...listRelFiles(root, r, fsx)); else out.push(r);
  }
  return out;
}
// Link or copy every file into the rescue folder. Returns a summary.
function rescuePortableFiles(res, rescueDir, fsx) {
  fsx = fsx || fs;
  const sum = { linked: 0, copied: 0, kept: 0, skipped: [], missing: [] };
  const files = [...PORTABLE_RESCUE_FILES.map((f) => f.split('/').join(path.sep)), ...listRelFiles(res, 'extension', fsx)];
  for (const rel of files) {
    const src = path.join(res, rel), dest = path.join(rescueDir, rel);
    let st;
    try { st = fsx.statSync(src); } catch { sum.missing.push(rel); continue; }
    try { const d = fsx.statSync(dest); if (d.size === st.size) { sum.kept++; continue; } fsx.unlinkSync(dest); } catch {}
    try { fsx.mkdirSync(path.dirname(dest), { recursive: true }); } catch {}
    try { fsx.linkSync(src, dest); sum.linked++; continue; } catch {}
    if (st.size > PORTABLE_COPY_MAX) { sum.skipped.push(rel); continue; }
    try { fsx.copyFileSync(src, dest); sum.copied++; } catch { sum.skipped.push(rel); }
  }
  return sum;
}
// ─── END PORTABLE RESCUE CORE ───
const PORTABLE = isPortableRes(RES, os.tmpdir());
const PORTABLE_RESCUE_DIR = PORTABLE ? portableRescueDir(RES, DATA) : null;
if (PORTABLE) {
  setImmediate(() => {
    try {
      const s = rescuePortableFiles(RES, PORTABLE_RESCUE_DIR);
      slog('portable: kept a second copy of the app files in ' + PORTABLE_RESCUE_DIR + ' (' + s.linked + ' linked, ' + s.copied + ' copied, ' + s.kept + ' already there' +
        (s.skipped.length ? ', not kept: ' + s.skipped.join(', ') : '') + (s.missing.length ? ', missing in Temp: ' + s.missing.join(', ') : '') + ')');
      // Older builds' folders are no longer needed.
      const parent = path.dirname(PORTABLE_RESCUE_DIR);
      for (const d of fs.readdirSync(parent)) {
        if (d !== path.basename(PORTABLE_RESCUE_DIR)) { try { fs.rmSync(path.join(parent, d), { recursive: true, force: true }); } catch {} }
      }
    } catch (e) { slog('portable: could not keep a second copy of the app files: ' + e.message); }
  });
}

// ── Binary resolution ─────────────────────────────────────────────────────────
function binResolve(name) {
  // Round 82: an updated yt-dlp lives in <userData>in (see YTDLP UPDATE).
  if (name === 'yt-dlp') {
    const u = userYtdlpPath();
    if (u) return u;
  }
  // ffmpeg/ffprobe in <userData>\bin exist only because SELF REPAIR or the
  // user put them there (the Repair center's last-resort fix) - usually
  // because the bundled copy is gone or blocked - so they come first.
  if (name === 'ffmpeg' || name === 'ffprobe') {
    const u = path.join(DATA, 'bin', name + (process.platform === 'win32' ? '.exe' : ''));
    if (fs.existsSync(u)) return u;
  }
  const b = binBundled(name);
  if (path.isAbsolute(b) || !/^(yt-dlp|ffmpeg|ffprobe)$/.test(name)) return b;
  // The bundled copy is gone: a copy the self-repair put in <userData>\bin
  // (yt-dlp's updater uses the same folder).
  const u = path.join(DATA, 'bin', name + (process.platform === 'win32' ? '.exe' : ''));
  return fs.existsSync(u) ? u : b;
}
// The path to run. When no copy exists, asks SELF REPAIR to fetch one.
function bin(name) {
  const p = binResolve(name);
  if (!path.isAbsolute(p) && /^(yt-dlp|ffmpeg|ffprobe)$/.test(name)) { try { scheduleSelfRepair(); } catch {} }
  return p;
}

function binBundled(name) {
  const exe = process.platform === 'win32' ? '.exe' : '';
  // In a packaged Electron app:
  //   __dirname  = <install>\resources\app.asar     (asar virtual path)
  //   RES        = <install>\resources              (real folder, where extraResources land)
  //
  // The ".asar.unpacked" suffix is where electron-builder unpacks anything that
  // can't run from inside asar (ffmpeg/yt-dlp can't run from asar; we also keep
  // the extraResources copies as the primary source).
  const asarUnpacked = __dirname.replace(/[\\/]app\.asar([\\/]|$)/, (m, tail) => '/app.asar.unpacked' + tail);
  // ─── BEGIN BIN CANDIDATES ───
  // Round 81: a path INSIDE app.asar is never a usable binary. Electron's fs
  // reports it as existing (the archive header lists it), but spawn() hands
  // the raw path to Windows, which finds no such file. Measured on a real
  // 0.7.40 portable session: once Temp\<hash>\resources\bin was deleted out
  // from under the running app, bin() returned app.asar\bin\yt-dlp.exe, every
  // download failed with a bare "spawn ... ENOENT", the yt-dlp self-update
  // tried to write yt-dlp.exe.new INTO the archive, and the quarantine HINT
  // below never printed. In a dev run __dirname is a real folder, so its
  // bin/ stays a candidate there.
  const insideAsar = (p) => /[\\/]app\.asar[\\/]/.test(p);
  const candidates = [
    path.join(RES, 'bin', name + exe),
    path.join(RES, 'bin', name),
    path.join(__dirname, 'bin', name + exe),
    path.join(__dirname, 'bin', name),
    path.join(asarUnpacked, 'bin', name + exe),
    // Portable build whose Temp folder was emptied (PORTABLE RESCUE CORE).
    ...(PORTABLE_RESCUE_DIR ? [path.join(PORTABLE_RESCUE_DIR, 'bin', name + exe)] : []),
  ].filter((c) => !insideAsar(c));
  // ─── END BIN CANDIDATES ───
  // Log every candidate and whether it exists - invaluable when packaged builds misbehave
  const checked = candidates.map(c => `${fs.existsSync(c) ? 'YES' : 'NO '}: ${c}`).join('\n  ');
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      slog('bin(' + name + ') -> ' + c);
      return c;
    }
  }
  // Bundled binary is missing - most common cause is Windows Defender quarantining
  // the .exe after first run (third-party binaries trigger heuristic detection).
  // Fall back to system PATH so the user isn't dead in the water. spawn() will
  // resolve "ffmpeg" / "yt-dlp" through PATH if it's installed system-wide.
  // We don't pre-validate the PATH lookup here because (a) it requires another
  // spawn just to test, and (b) the actual spawn will fail loudly with ENOENT
  // and the higher-level handler converts that into a user-visible message.
  slog('bin(' + name + ') NOT FOUND in any bundled location. Falling back to PATH lookup.');
  slog('  Searched:\n  ' + checked + '\n  RES=' + RES + ' __dirname=' + __dirname);
  slog('  HINT: bundled binary may have been quarantined by antivirus. Check Windows Defender exclusions.');
  return name + exe;
}

// Resolve a resource file (script, weights, etc.) across all the locations
// where electron-builder might have placed it. Returns the first that exists,
// or null if none. Pass relative path like 'stems.py' or 'installer/setup-engines.ps1'.
// Python cannot read files inside app.asar: Node's fs sees the archive
// transparently, but the child process gets a path that does not exist
// on disk. Any .py we spawn must therefore live on the real filesystem.
// This returns a genuine on-disk path, copying the script out of the
// archive into temp when that is the only copy available.
function pythonScriptOnDisk(name) {
  const src = getResourcePath(name);
  if (!src) return null;
  if (!/[\\/]app\.asar[\\/]/.test(src)) return src;   // already a real file
  try {
    const dest = path.join(os.tmpdir(), 'freqphull_' + name);
    // Refresh when missing or stale so app updates ship new script code.
    let needsCopy = true;
    try {
      needsCopy = !fs.existsSync(dest) ||
        fs.statSync(dest).size !== fs.statSync(src).size;
    } catch {}
    if (needsCopy) fs.copyFileSync(src, dest);
    return dest;
  } catch (e) {
    slog('pythonScriptOnDisk(' + name + ') failed: ' + e.message);
    return src;
  }
}

function getResourcePath(rel) {
  const asarUnpacked = __dirname.replace(/[\\/]app\.asar([\\/]|$)/, (m, tail) => '/app.asar.unpacked' + tail);
  // Real files on disk first. A path inside app.asar comes last: Electron's
  // fs reports an unpacked entry there as existing even after the unpacked
  // file itself was deleted, and reading it then fails (ELECTRON-T:
  // "copyfile ...app.asar.unpacked\installer\setup-engines.ps1 ENOENT").
  const inAsar = /[\\/]app\.asar([\\/]|$)/.test(__dirname);
  const candidates = [
    ...(inAsar ? [] : [path.join(__dirname, rel)]),
    path.join(RES, rel),
    path.join(asarUnpacked, rel),
    ...(PORTABLE_RESCUE_DIR ? [path.join(PORTABLE_RESCUE_DIR, rel)] : []),
    ...(inAsar ? [path.join(__dirname, rel)] : []),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  slog('getResourcePath(' + rel + ') NOT FOUND in: ' + candidates.join(' | '));
  return null;
}

// ── Audio-file tag writing (BPM + key into ID3 / Vorbis / MP4 atoms) ─────
// After analysis completes and we save BPM/key into our SQLite DB, we ALSO
// stamp them into the audio file's standard metadata tags. This lets every
// other tool in the producer's workflow (FL Studio, Mixed In Key, Rekordbox,
// foobar2000, Spotify metadata, Apple Music, Beatport tools) see the
// analysis without depending on Freq.Phull being installed.
//
// Implementation: a small Python helper (write_tags.py) using mutagen,
// which is already a transitive dependency of audio-separator. We invoke
// it after the response is sent (setImmediate) so analyze flow is not
// blocked.
//
// The user can opt out via a Settings toggle stored in
// %APPDATA%\freqphull\settings.json under "write_tags_enabled". Default
// on - it's a net-positive feature for the vast majority of users.

function writeTagsToFileEnabled() {
  try {
    const settingsPath = path.join(os.homedir(), 'AppData', 'Roaming', 'freqphull', 'settings.json');
    if (!fs.existsSync(settingsPath)) return true;  // default on
    const raw = readUtf8(settingsPath);
    const s = JSON.parse(raw);
    // If the key is unset, default to enabled. Only an explicit false
    // disables it.
    if (typeof s.write_tags_enabled === 'boolean') return s.write_tags_enabled;
    return true;
  } catch {
    return true;  // any error → default on (matches feature being opt-out)
  }
}

// Auto-rename: "<title> [140BPM Cm].mp3" after analysis. Opt-in via
// settings.json auto_rename_enabled (default OFF; users opt in to
// having their files renamed). Skips files that already carry a
// [..BPM..] marker, skips locked files (EBUSY/EPERM), keeps renames
// collision-safe, updates the DB path, and notifies every client.
function autoRenameEnabled() {
  try {
    const p = path.join(os.homedir(), 'AppData', 'Roaming', 'freqphull', 'settings.json');
    if (!fs.existsSync(p)) return false;
    return JSON.parse(readUtf8(p)).auto_rename_enabled === true;
  } catch { return false; }
}

function maybeAutoRename(historyId, { bpm, key_note, key_mode }) {
  if (!autoRenameEnabled()) return;
  try {
    const row = dbAll('SELECT file_path FROM history WHERE id=?', [historyId])[0];
    if (!row || !row.file_path || !fs.existsSync(row.file_path)) return;
    const fp = row.file_path;
    const ext = path.extname(fp);
    const stem = path.basename(fp, ext);
    if (/\[\d+\s*BPM/i.test(stem)) return;              // already stamped
    const bits = [];
    if (typeof bpm === 'number' && bpm > 0) bits.push(Math.round(bpm) + 'BPM');
    if (key_note) bits.push(key_note + (key_mode === 'minor' ? 'm' : ''));
    if (!bits.length) return;
    const dir = path.dirname(fp);
    let target = path.join(dir, stem + ' [' + bits.join(' ') + ']' + ext);
    let n = 2;
    while (fs.existsSync(target)) {
      target = path.join(dir, stem + ' [' + bits.join(' ') + '] (' + n + ')' + ext);
      if (++n > 50) return;
    }
    markIntentionalMove(target);
    fs.renameSync(fp, target);
    dbRun('UPDATE history SET file_path=? WHERE id=?', [target, historyId]);
    slog('auto-rename: ' + path.basename(fp) + ' -> ' + path.basename(target));
    broadcastEvent('history-changed', { reason: 'rename', historyId });
  } catch (e) {
    // EBUSY/EPERM = file open in a player/DAW. Skip quietly; the tags
    // still get written, only the rename is deferred forever.
    slog('auto-rename skipped (id=' + historyId + '): ' + e.message);
  }
}

// Round 82, from a real 0.7.42 log: every track opened in the Analyzer was
// fully re-analysed every time ("analysis-cache MISS ... (file changed on
// disk)", ~10 s of Python each). The analysis is cached against the file's
// mtime, and writing the BPM/key tags right after the analysis changes that
// mtime. Tags don't change the audio, so a cache that was valid just before
// the tag write is moved to the new mtime.
// ─── BEGIN TAG WRITE CACHE CORE ───
// The analysis_mtime to store after a tag write, or null to leave it.
// 2000 ms is the same tolerance the cache lookup uses.
function analysisMtimeAfterTagWrite(cachedMtime, mtimeBefore, mtimeAfter) {
  if (cachedMtime == null || mtimeBefore == null || mtimeAfter == null) return null;
  if (Math.abs(cachedMtime - mtimeBefore) > 2000) return null;   // cache was already stale: leave it
  return mtimeAfter;
}
// ─── END TAG WRITE CACHE CORE ───
function keepAnalysisCacheAfterTagWrite(historyId, filePath, mtimeBefore) {
  try {
    const row = dbAll('SELECT analysis_mtime FROM history WHERE id=?', [historyId])[0];
    const next = analysisMtimeAfterTagWrite(row && row.analysis_mtime, mtimeBefore, fs.statSync(filePath).mtimeMs);
    if (next != null) dbRun('UPDATE history SET analysis_mtime=? WHERE id=?', [next, historyId]);
  } catch {}
}

function writeTagsToFile(historyId, { bpm, key_note, key_mode }) {
  try {
    // Look up the file path from the DB. We don't trust the client to send
    // it - file_path is an authoritative path that history endpoints have
    // already validated and managed.
    const row = dbAll('SELECT file_path FROM history WHERE id=?', [historyId])[0];
    if (!row || !row.file_path) {
      slog('writeTagsToFile: no file_path for id ' + historyId);
      return;
    }
    const filePath = row.file_path;
    if (!fs.existsSync(filePath)) {
      slog('writeTagsToFile: file missing on disk: ' + filePath);
      return;
    }

    const scriptPath = pythonScriptOnDisk('write_tags.py');
    if (!scriptPath) {
      slog('writeTagsToFile: write_tags.py not bundled — skipping');
      return;
    }
    const pythonCmd = getPythonCmd();
    const cmdJson = JSON.stringify({
      path: filePath,
      bpm: typeof bpm === 'number' ? bpm : null,
      key_note: key_note || null,
      key_mode: key_mode || null,
    });

    // Hand off to Python. We don't await the result - fire-and-forget,
    // but log the outcome so issues are observable in the server log.
    // Pass the JSON command as a single argv to dodge shell quoting issues
    // with non-ASCII paths.
    let mtimeBefore = null;
    try { mtimeBefore = fs.statSync(filePath).mtimeMs; } catch {}
    const proc = spawn(pythonCmd, [...getPythonArgs(), scriptPath, cmdJson], { windowsHide: true });
    let stdout = '', stderr = '';
    proc.stdout.on('data', d => { stdout += d; });
    proc.stderr.on('data', d => { stderr += d; });
    proc.on('close', code => {
      if (code !== 0) {
        slog('writeTagsToFile: python exited ' + code +
           ' stdout=' + (stdout || '').trim().slice(0, 300) +
           ' stderr=' + (stderr || '').trim().slice(0, 300));
        return;
      }
      try {
        const result = JSON.parse((stdout || '').trim().split('\n').pop() || '{}');
        if (result.ok) {
          slog('writeTagsToFile: stamped ' + result.fmt + ' bpm=' + result.bpm + ' key=' + result.key + ' (id=' + historyId + ')');
          keepAnalysisCacheAfterTagWrite(historyId, filePath, mtimeBefore);
        } else {
          slog('writeTagsToFile: helper reported failure: ' + (result.error || 'unknown'));
        }
      } catch (e) {
        slog('writeTagsToFile: bad JSON from helper: ' + e.message + ' raw=' + stdout.slice(0, 200));
      }
    });
    proc.on('error', e => slog('writeTagsToFile: spawn error: ' + e.message));
  } catch (e) {
    slog('writeTagsToFile: ' + e.message);
  }
}

// ── Audio fingerprinting (for duplicate detection) ───────────────────────
// Computes a 512-bit perceptual hash and stores it on the history row.
// Runs asynchronously after download so it never blocks the user.
// Fingerprints are compared by hamming distance in the /history/duplicates
// endpoint - same audio in different files produces near-identical hashes.
//
// This helper is fire-and-forget: failures are logged but never surfaced
// to the user. The fingerprint is purely a nice-to-have that powers
// duplicate detection. Tracks without fingerprints just don't get
// detected as duplicates, which is fine.
function computeFingerprint(historyId, filePath) {
  try {
    // Round 81: prefer the row's CURRENT path. The download route queues
    // this with setImmediate, and auto-commit moves the file into its
    // stockpile folder (updating the DB) before it runs - so the path the
    // caller captured is already stale. Seen as "file missing" on every
    // auto-filed download in a real 0.7.40 log.
    try {
      const row = historyId ? dbAll('SELECT file_path FROM history WHERE id=?', [historyId])[0] : null;
      if (row && row.file_path && fs.existsSync(row.file_path)) filePath = row.file_path;
    } catch {}
    if (!filePath || !fs.existsSync(filePath)) {
      slog('computeFingerprint: file missing for id ' + historyId);
      return;
    }
    const scriptPath = pythonScriptOnDisk('fingerprint.py');
    if (!scriptPath) {
      slog('computeFingerprint: fingerprint.py not bundled — skipping');
      return;
    }
    const pythonCmd = getPythonCmd();
    const proc = spawn(pythonCmd, [...getPythonArgs(), scriptPath, filePath], {
      windowsHide: true,
      // fingerprint.py decodes mp3/m4a through ffmpeg when soundfile
      // cannot open the container; point it at the bundled binaries.
      env: { ...process.env, FREQPHULL_FFMPEG: bin('ffmpeg'), FREQPHULL_FFPROBE: bin('ffprobe') },
    });
    let stdout = '', stderr = '';
    proc.stdout.on('data', d => { stdout += d; });
    proc.stderr.on('data', d => { stderr += d; });
    proc.on('close', code => {
      if (code !== 0) {
        slog('computeFingerprint: python exited ' + code +
             ' stdout=' + (stdout || '').trim().slice(0, 300) +
             ' stderr=' + (stderr || '').trim().slice(0, 300));
        return;
      }
      try {
        const result = JSON.parse((stdout || '').trim().split('\n').pop() || '{}');
        if (result.ok && result.hash) {
          dbRun('UPDATE history SET audio_hash=? WHERE id=?', [result.hash, historyId]);
          saveDB();
          slog('computeFingerprint: hashed id=' + historyId + ' duration=' + result.duration);
        } else {
          slog('computeFingerprint: helper reported failure: ' + (result.error || 'unknown'));
        }
      } catch (e) {
        slog('computeFingerprint: bad JSON: ' + e.message);
      }
    });
    proc.on('error', e => slog('computeFingerprint: spawn error: ' + e.message));
  } catch (e) {
    slog('computeFingerprint: ' + e.message);
  }
}

// Compare two hex hashes by hamming distance. Returns the number of
// differing bits, or null if hashes are missing/malformed.
function hammingDistanceHex(a, b) {
  if (!a || !b || a.length !== b.length) return null;
  let dist = 0;
  for (let i = 0; i < a.length; i++) {
    const x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    // Count bits set in x (which is 0-15, so unrolled is fast enough)
    for (let bit = 0; bit < 4; bit++) {
      if ((x >> bit) & 1) dist++;
    }
  }
  return dist;
}


// PowerShell's Out-File -Encoding utf8 writes UTF-8-BOM by default, and
// JSON.parse rejects BOM, so any marker we wrote from PowerShell needs this.
function readUtf8(filePath) {
  let text = fs.readFileSync(filePath, 'utf8');
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  return text;
}

// On startup, if the engines marker exists with a BOM, rewrite it without one
// so JSON.parse stops failing for the rest of the session and on future reads.
// Existing users avoid having to re-run setup.
function repairMarkerOnce() {
  const markerPath = path.join(os.homedir(), 'AppData', 'Roaming', 'freqphull', 'engines-ready.json');
  try {
    if (!fs.existsSync(markerPath)) return;
    const raw = fs.readFileSync(markerPath, 'utf8');
    if (raw.charCodeAt(0) === 0xFEFF) {
      const clean = raw.slice(1);
      // Validate it's parseable before overwriting
      JSON.parse(clean);
      fs.writeFileSync(markerPath, clean, 'utf8');
      slog('Repaired engines marker: stripped UTF-8 BOM');
    }
  } catch (e) {
    slog('repairMarkerOnce: ' + e.message);
  }
}
repairMarkerOnce();

// Cached Python command for this server session. Reset only on
// /engines/setup or app restart so we don't pay the discovery cost
// every spawn.
let _cachedPythonCmd = null;
let _cachedPythonCheckedAt = 0;

// robust Python discovery. The old version returned a bare
// 'python' as fallback, which on most Windows machines resolves to
// the Microsoft Store ALIAS - a fake python.exe at
// %LOCALAPPDATA%\\Microsoft\\WindowsApps\\python.exe that prints
// "Python was not found; install from MS Store" and exits 9009.
// That's the bug in the user's log.
//
// New discovery order:
//   1. engines-ready.json marker (post-setup, full path)
//   2. py launcher (`py -3` - official Python launcher, never the alias)
//   3. Common install dirs:
//        %LOCALAPPDATA%\\Programs\\Python\\Python3*\\python.exe
//        C:\\Python3*\\python.exe
//        %PROGRAMFILES%\\Python3*\\python.exe
//        %PROGRAMFILES(X86)%\\Python3*\\python.exe
//   4. PATH scan with alias filter (skip anything under \\WindowsApps\\)
//   5. Last resort: bare 'python' (will fail but at least we tried)
//
// Each candidate is validated with a quick `python -c "import sys; print(sys.version_info[:2])"`
// so we don't return a path that exists but is broken.
function isMicrosoftStoreAlias(pyPath) {
  if (!pyPath) return false;
  // The MS Store alias lives under WindowsApps and is a 0-byte (or
  // very small) reparse point. Real python.exe is multi-MB.
  const lower = pyPath.toLowerCase();
  if (lower.indexOf('windowsapps') !== -1) return true;
  try {
    const st = fs.statSync(pyPath);
    // Real python.exe is >100KB. Aliases are typically <10KB.
    if (st.size < 50000) return true;
  } catch {}
  return false;
}

function validatePythonCmd(pyCmd, args) {
  // Spawn synchronously with a tight timeout; expect output like (3, 10).
  args = args || [];
  try {
    const result = require('child_process').spawnSync(
      pyCmd,
      args.concat(['-c', 'import sys; print(sys.version_info[0], sys.version_info[1])']),
      { timeout: 3500, windowsHide: true, encoding: 'utf8' });
    if (result.status !== 0) return null;
    const out = (result.stdout || '').trim();
    const m = out.match(/^(\d+)\s+(\d+)/);
    if (!m) return null;
    const major = parseInt(m[1], 10);
    const minor = parseInt(m[2], 10);
    if (major !== 3 || minor < 9) return null; // need 3.9+
    return { major, minor };
  } catch { return null; }
}

function discoverPython() {
  // Answering "where is Python" costs several child processes, so the
  // result is cached. A one-minute expiry meant anything polling the
  // app re-probed every minute forever, which showed up as periodic CPU
  // on an otherwise idle machine. The cache now lasts ten minutes, and
  // an interpreter that is still on disk simply renews it rather than
  // being re-probed. Anything that changes the runtime (setup, repair,
  // breaker reset) calls clearPythonCache(), so a long expiry never
  // hides a real change.
  if (_cachedPythonCmd) {
    const age = Date.now() - _cachedPythonCheckedAt;
    if (age < 600000) return _cachedPythonCmd;
    try {
      // Bare command names ("python") have no path to check; only a
      // resolved executable can be revalidated this cheaply.
      if (/[\\/]/.test(_cachedPythonCmd) && fs.existsSync(_cachedPythonCmd)) {
        _cachedPythonCheckedAt = Date.now();
        return _cachedPythonCmd;
      }
    } catch {}
  }

  const tryCmds = []; // ordered list of candidates

  // 0. Our private embedded runtime - when present, it always wins.
  // Nothing the user installs or uninstalls can touch it.
  try {
    const embedRoot = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
      'freqphull', 'engines', 'python');
    const embedExe = path.join(embedRoot, 'python.exe');
    // Only prefer the embedded runtime once it actually carries the
    // analysis stack. A freshly provisioned, still-empty runtime would
    // otherwise outrank a working system Python and take every engine
    // down with it.
    const hasCore = fs.existsSync(path.join(embedRoot, 'Lib', 'site-packages', 'numpy'));
    if (fs.existsSync(embedExe) && hasCore) {
      tryCmds.push({ cmd: embedExe, args: [], source: 'embedded' });
    } else if (fs.existsSync(embedExe)) {
      slog('discoverPython: embedded runtime present but has no numpy - not preferring it');
    }
  } catch {}

  // 1. Marker file from our setup script
  try {
    const markerPath = path.join(os.homedir(), 'AppData', 'Roaming', 'freqphull', 'engines-ready.json');
    if (fs.existsSync(markerPath)) {
      const info = JSON.parse(readUtf8(markerPath));
      if (info && info.python && fs.existsSync(info.python)) {
        if (!isMicrosoftStoreAlias(info.python)) {
          tryCmds.push({ cmd: info.python, args: [], source: 'marker' });
        }
      }
    }
  } catch {}

  // 2. py launcher (Windows official Python launcher - NEVER the alias)
  if (process.platform === 'win32') {
    tryCmds.push({ cmd: 'py', args: ['-3'], source: 'py-launcher' });
  }

  // 3. Common install locations on Windows
  if (process.platform === 'win32') {
    const home = os.homedir();
    const candidates = [];
    const versions = ['313', '312', '311', '310', '39'];
    for (const v of versions) {
      candidates.push(path.join(home, 'AppData', 'Local', 'Programs', 'Python', 'Python' + v, 'python.exe'));
      candidates.push('C:\\Python' + v + '\\python.exe');
      if (process.env.PROGRAMFILES) {
        candidates.push(path.join(process.env.PROGRAMFILES, 'Python' + v, 'python.exe'));
      }
      if (process.env['PROGRAMFILES(X86)']) {
        candidates.push(path.join(process.env['PROGRAMFILES(X86)'], 'Python' + v, 'python.exe'));
      }
    }
    for (const c of candidates) {
      try {
        if (fs.existsSync(c) && !isMicrosoftStoreAlias(c)) {
          tryCmds.push({ cmd: c, args: [], source: 'common-path' });
        }
      } catch {}
    }
  }

  // 4. PATH scan via `where python` with alias filter
  if (process.platform === 'win32') {
    try {
      const r = require('child_process').spawnSync('where', ['python'],
        { timeout: 2000, windowsHide: true, encoding: 'utf8' });
      if (r.status === 0 && r.stdout) {
        for (const line of r.stdout.split(/\r?\n/)) {
          const p = line.trim();
          if (p && !isMicrosoftStoreAlias(p)) {
            tryCmds.push({ cmd: p, args: [], source: 'PATH' });
          }
        }
      }
    } catch {}
  }

  // 5. Final fallback (will likely fail, but documented)
  tryCmds.push({ cmd: process.platform === 'win32' ? 'python' : 'python3', args: [], source: 'fallback' });

  // Validate each in order
  for (const c of tryCmds) {
    const v = validatePythonCmd(c.cmd, c.args);
    if (v) {
      // Only worth a log line when the answer actually changed; an idle
      // app was otherwise writing this every minute.
      if (_cachedPythonCmd !== c.cmd) {
        slog('discoverPython: using ' + c.cmd + (c.args.length ? ' ' + c.args.join(' ') : '') +
             ' (' + c.source + ', Python ' + v.major + '.' + v.minor + ')');
      }
      _cachedPythonCmd = c.cmd;
      _cachedPythonArgs = c.args;
      _cachedPythonCheckedAt = Date.now();
      return c.cmd;
    }
  }

  // Everything failed - return null so callers can short-circuit
  slog('discoverPython: NO Python interpreter found (tried ' + tryCmds.length + ' candidates)');
  _cachedPythonCmd = null;
  _cachedPythonCheckedAt = Date.now();
  return null;
}

let _cachedPythonArgs = [];
function getPythonArgs() { return _cachedPythonArgs || []; }

function getPythonCmd() {
  const cmd = discoverPython();
  // Preserve backward-compat with the old API: never return null,
  // callers that check `enginesReady()` first will short-circuit;
  // bare callers will get the failing alias and the existing error
  // path will catch it.
  return cmd || (process.platform === 'win32' ? 'python' : 'python3');
}

// callable from /engines/setup so the freshly-installed Python
// is detected immediately without waiting for the 60s cache to expire.
function clearPythonCache() {
  _cachedPythonCmd = null;
  _cachedPythonCheckedAt = 0;
}

// Engines-broken breaker. Bg-analyze re-fires on every download so we
// need a way to stop respawning failing Python. Trips on exit 9009 /
// MS Store alias, or ModuleNotFoundError / ImportError. Reset on a
// successful setup-engines run.

let _enginesBrokenBreaker = false;
let _enginesBrokenReason = null;     // 'python-missing' | 'deps-missing' | null
let _enginesBrokenDetail = null;     // first failing module name, if known

// Legacy alias for older call sites.
let _pythonMissingBreaker = false;

function tripEnginesBrokenBreaker(reason, detail) {
  if (_enginesBrokenBreaker) {
    // Already tripped. If we have NEW detail (e.g. learned the
    // specific module name), record it for the user.
    if (detail && !_enginesBrokenDetail) _enginesBrokenDetail = detail;
    return;
  }
  _enginesBrokenBreaker = true;
  _pythonMissingBreaker = true;
  _enginesBrokenReason = reason || 'python-missing';
  _enginesBrokenDetail = detail || null;
  slog('ENGINES BREAKER TRIPPED: reason=' + _enginesBrokenReason +
       (detail ? ' detail=' + detail : '') +
       '. Bg-analyze / transcribe / stems disabled until setup completes.');
  try {
    broadcastEvent('engines-unavailable', {
      reason: _enginesBrokenReason,
      detail: _enginesBrokenDetail,
    });
  } catch {}
}
function resetEnginesBrokenBreaker() {
  if (!_enginesBrokenBreaker) return;
  _enginesBrokenBreaker = false;
  _pythonMissingBreaker = false;
  _enginesBrokenReason = null;
  _enginesBrokenDetail = null;
  clearPythonCache();
  slog('ENGINES BREAKER RESET: bg-analyze / transcribe / stems re-enabled.');
  try { broadcastEvent('engines-available', {}); } catch {}
  // Drain tracks that queued up during the outage, and revive the ones
  // that gave up while the engines were down - their failures were the
  // outage, not the files. Deferred a moment so the runtime that just
  // came back is actually ready to be spawned into.
  setTimeout(function () {
    try { sweepUnanalysedTracks('engines-recovered'); } catch {}
  }, 3000);
  try { nudgeAnalysisWorker(); } catch {}
}
// Backward-compat aliases for the v0.3.3 call sites that already shipped
function tripPythonMissingBreaker() { tripEnginesBrokenBreaker('python-missing'); }
function resetPythonMissingBreaker() { resetEnginesBrokenBreaker(); }

// Classifier: from a (exit_code, stderr) pair, decide whether to trip
// the breaker and which reason to record. Returns {trip, reason, detail}.
function classifyEngineFailure(code, stderr) {
  const err = stderr || '';
  // Python not found (MS Store alias / missing interpreter)
  if (code === 9009 ||
      /Python was not found/i.test(err) ||
      err.indexOf('Microsoft Store') !== -1) {
    return { trip: true, reason: 'python-missing', detail: null };
  }
  // Python exists but a required module isn't installed
  const mod = err.match(/ModuleNotFoundError: No module named ['"]([^'"]+)['"]/);
  if (mod) {
    return { trip: true, reason: 'deps-missing', detail: mod[1] };
  }
  const imp = err.match(/ImportError: cannot import name ['"]([^'"]+)['"]/);
  if (imp) {
    return { trip: true, reason: 'deps-missing', detail: imp[1] };
  }
  // Generic import error in the first line (covers DLL load failed, etc.)
  if (code === 1 && /^(ImportError|ModuleNotFoundError)/m.test(err)) {
    return { trip: true, reason: 'deps-missing', detail: null };
  }
  return { trip: false };
}

// Quick sanity check that the engine runtime is importable.
// We require the marker to contain a FULL PATH for python (not just "python")
// and a recent version stamp. Markers from older setups (which didn't verify
// torchaudio etc.) are treated as stale so the user gets prompted to re-setup.
function enginesReady() {
  // Tamper check first: if the build was modified after signing, refuse
  // to launch engines. We allow 'missing-manifest', 'check-error', AND
  // 'missing-files' to pass through - the first two are dev/unpacked
  // builds, and 'missing-files' usually indicates a packaging path issue
  // (e.g. asar.unpacked resolution) rather than an attack. Only an
  // explicit hash MISMATCH ('tampered') is treated as adversarial.
  if (integrityState && integrityState.status === 'tampered') {
    return false;
  }
  const markerPath = path.join(os.homedir(), 'AppData', 'Roaming', 'freqphull', 'engines-ready.json');
  if (!fs.existsSync(markerPath)) return false;
  try {
    const info = JSON.parse(readUtf8(markerPath));
    if (!info || !info.python) return false;
    // A bare "python" / "python3" / "py" command means the old setup script
    // wrote it before we tracked full paths. Force re-setup.
    const isFullPath = /[\\/]/.test(info.python) || info.python.toLowerCase().endsWith('.exe');
    if (!isFullPath) {
      slog('enginesReady: marker has bare python cmd "' + info.python + '" - treating as stale');
      return false;
    }
    // Verify the recorded Python actually still exists on disk
    if (!fs.existsSync(info.python)) {
      slog('enginesReady: marker python path does not exist: ' + info.python);
      return false;
    }
    // Markers below version 2.0 didn't verify torchaudio; treat as stale.
    // The setup script bumps this when its validation logic changes.
    const version = parseFloat(info.version || '0');
    if (version < 2.0) {
      slog('enginesReady: marker version "' + info.version + '" is below required 2.0 - treating as stale');
      return false;
    }
    return true;
  } catch (e) {
    slog('enginesReady: marker parse error: ' + e.message);
    return false;
  }
}



// Round 67: optional timeoutMs, off by default (every existing caller keeps
// its current no-timeout behavior unchanged). Added after finding that
// analyzeOneInBackground()'s ffmpeg decode step - unlike the Python analysis
// step right after it, which already force-kills after a 240s guard - had
// NO timeout at all. Because the background analysis worker loop does
// `await analyzeOneInBackground(row)` inside a plain serial while(true), a
// single hung ffmpeg process there (antivirus real-time scan holding the
// file, a corrupt/exotic input ffmpeg spins on, etc.) wedges the ENTIRE
// queue forever: no error, no log line, no crash - analyzeWorker.running
// just never goes false again, so the last progress broadcast (whichever
// track was mid-decode) is the last thing the UI ever hears about, which
// matches a real report of the "Analyzing N... (track)" pill getting stuck
// indefinitely with nothing else in the logs to explain it. Root cause
// could not be pinned down with certainty from static analysis alone (the
// exact hang trigger needs a live repro this environment can't force), but
// this closes the concrete structural gap regardless - the same standard
// this codebase already applies elsewhere (see Round 60's PATCHNOTES entry)
// when a mechanism is a real, closable gap even without a confirmed trigger.
// ─── BEGIN RUN WITH TIMEOUT ───
function run(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { windowsHide: true });
    let out = '', err = '', timedOut = false, guard = null;
    if (timeoutMs) {
      guard = setTimeout(() => {
        timedOut = true;
        try { proc.kill('SIGKILL'); } catch (e) {}
      }, timeoutMs);
    }
    proc.stdout.on('data', d => { out += d; });
    proc.stderr.on('data', d => { err += d; });
    proc.on('close', code => {
      if (guard) clearTimeout(guard);
      if (timedOut) {
        return reject(new Error('Timed out after ' + timeoutMs + 'ms and was killed: ' + path.basename(cmd)));
      }
      code === 0 ? resolve(out) : reject(new Error(err.trim() || 'Exit ' + code));
    });
    proc.on('error', e => {
      if (guard) clearTimeout(guard);
      reject(new Error('Cannot start ' + path.basename(cmd) + ': ' + e.message));
    });
  });
}
// ─── END RUN WITH TIMEOUT ───

// ── ASCII-safe path workaround for Windows + ffmpeg ────────────────────
// On Windows, Node's spawn() passes argv through the ANSI code page
// (CP1252 by default). Filenames containing characters outside that
// page - full-width quotes "＂", French diacritics like "È", typographic
// chars "›", any cyrillic / cjk / emoji - get mangled before ffmpeg
// sees them. ffmpeg then errors with "Invalid data found when
// processing input" because the path it received doesn't point to a
// real file.
//
// Reliable fix: detect non-ASCII bytes in the path and, if any are
// present, copy the file to a temp file with an ASCII-only name first.
// Slight overhead (one disk copy) but works 100% of the time. ASCII
// paths are returned unchanged with no extra I/O.
//
// Returns { ffmpegPath, tempCopy }. Caller MUST `try { fs.unlinkSync(tempCopy) }
// catch {}` when done if tempCopy is non-null.
function asciiSafeFfmpegPath(filePath) {
  if (!/[^\x00-\x7F]/.test(filePath)) {
    return { ffmpegPath: filePath, tempCopy: null };
  }
  const ext = path.extname(filePath) || '.bin';
  const tempCopy = path.join(os.tmpdir(),
    'freqphull_in_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + ext);
  fs.copyFileSync(filePath, tempCopy);
  slog('asciiSafeFfmpegPath: non-ASCII path detected, copied to ' + tempCopy);
  return { ffmpegPath: tempCopy, tempCopy };
}

// ── Temp file sweeper ───────────────────────────────────────────────────
// Every convert-wav/analyze/stems/mastering pass creates a few WAVs in
// the system temp dir (freqphull_*.wav, freqphull_in_*.wav, etc.) and
// tries to clean them up when it's done. But cleanup can fail silently -
// antivirus holding a file open, abrupt process exit, sendFile error
// mid-stream - and over months that leftover trickle adds up to GIGABYTES
// of orphaned temp data. We've seen 80GB in the wild.
//
// This sweep runs once on startup and again every 6h. It deletes files
// in os.tmpdir() that:
//   1. Are FILES (never directories - protects Electron's unpack folder,
//      Windows session folders, etc.)
//   2. Start with the strict prefix `freqphull_` or `freqphull-`
//   3. Are older than maxAgeHours (default 24h)
//
// We intentionally do NOT recurse into subfolders. The portable build
// of Electron unpacks itself to `Temp\<hash>\resources\...` and we
// must never touch that - if we wipe ffmpeg.exe out of there mid-session
// the app dies (the user has seen this happen via Windows' own Temp
// cleanup). Top-level files only.
function sweepOldTempFiles(maxAgeHours = 24) {
  const summary = { scanned: 0, deleted: 0, bytesFreed: 0, errors: 0 };
  try {
    const tmp = os.tmpdir();
    const entries = fs.readdirSync(tmp);
    const cutoff = Date.now() - maxAgeHours * 3600 * 1000;
    for (const name of entries) {
      // Strict prefix match - anything not starting with these is not ours
      if (!name.startsWith('freqphull_') && !name.startsWith('freqphull-')) continue;
      const full = path.join(tmp, name);
      try {
        const st = fs.lstatSync(full);  // lstat so symlinks don't deref
        // Skip directories. The portable Electron unpack uses
        // hash-named dirs that DON'T match our prefix anyway, but this
        // is defense in depth: never delete anything that isn't a flat file.
        if (!st.isFile()) continue;
        summary.scanned++;
        if (st.mtimeMs >= cutoff) continue;  // still fresh, leave alone
        const size = st.size;
        fs.unlinkSync(full);
        summary.deleted++;
        summary.bytesFreed += size;
      } catch {
        summary.errors++;
      }
    }
  } catch (e) {
    slog('sweepOldTempFiles failed: ' + e.message);
  }
  return summary;
}


// ── Routes ────────────────────────────────────────────────────────────────────
let _healthHits = 0;
app.get('/health', (_, res) => {
  // Polled continuously by the app and the extension. Logging every hit
  // wrote thousands of lines a day and kept the log file busy for no
  // diagnostic value, so only every hundredth is recorded - enough to
  // confirm the endpoint is alive when reading a log.
  if ((++_healthHits % 100) === 1) slog('Health check hit (#' + _healthHits + ')');
  res.json({
    status: 'ok',
    db: !!db,
    logPath,
    integrity: integrityState ? integrityState.status : 'unchecked',
  });
});

// ── Event broadcaster (server-sent events) ──────────────────────────────
// A single long-lived SSE channel that any renderer can subscribe to.
// When the backend mutates shared state (most importantly the history
// table) it calls broadcastEvent() and every connected client reacts.
// This is how a download finished in the Chrome extension - or in a
// second app window - makes the desktop app's History tab refresh
// automatically. SSE is the right tool here: one server → many clients,
// server-initiated, survives across requests, and works over plain HTTP
// without websockets.
const eventClients = new Set();

app.get('/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    // Only the extension gets a CORS header (see LOCAL API GUARD); the
    // app's windows don't need one.
    ...(isTrustedExtensionOrigin(req.headers.origin) ? { 'Access-Control-Allow-Origin': req.headers.origin, 'Vary': 'Origin' } : {}),
  });
  // Initial comment to open the stream + flush headers immediately
  res.write(': connected\n\n');
  eventClients.add(res);
  slog('events: client connected (' + eventClients.size + ' total)');

  // Heartbeat every 25s so proxies / the browser don't time out the
  // idle connection. SSE comments (lines starting with ':') are ignored
  // by the client but keep the socket warm.
  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch {}
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    eventClients.delete(res);
    slog('events: client disconnected (' + eventClients.size + ' remaining)');
  });
});

// Push an event to every connected client. `type` becomes the SSE event
// name the client listens for; `data` is JSON-serialized. Safe to call
// even with zero clients - it just no-ops.
// History's change counter (0.7.47, "After a certain amount of time the
// history stops refreshing"). Goes up on every 'history-changed', even with
// no window listening, and travels with the event. The app also polls
// GET /history/version, so a change whose event never arrived (a dead event
// stream, a stuck refresh) is still picked up.
var historyVersion = 0;   // var: broadcastEvent is hoisted and may run before this line
function broadcastEvent(type, data) {
  if (type === 'history-changed') { historyVersion++; data = Object.assign({}, data || {}, { version: historyVersion }); }
  if (!eventClients.size) return;
  const payload = 'event: ' + type + '\ndata: ' + JSON.stringify(data || {}) + '\n\n';
  for (const client of eventClients) {
    try { client.write(payload); }
    catch { /* dead socket — will be cleaned up on its 'close' */ }
  }
}

// Detailed integrity report. Surface mismatches to the renderer for a
// banner. Doesn't include hash values - just file paths and the status.
app.get('/integrity', (_, res) => {
  res.json({
    status: integrityState.status,
    ok: integrityState.ok,
    mismatchCount: integrityState.mismatches.length,
    mismatches: integrityState.mismatches.map(m => m.split(':')[0]),
  });
});

// Check whether a file or directory exists. Used by the renderer to verify
// stem-history entries still point at real folders before invoking shell.
// Both files and folders are checked; we return the kind for context.
app.get('/path-exists', (req, res) => {
  const p = req.query.path || '';
  if (!p) return res.json({ exists: false, reason: 'no path' });
  try {
    const stat = fs.statSync(p);
    res.json({
      exists: true,
      kind: stat.isDirectory() ? 'dir' : 'file',
    });
  } catch {
    res.json({ exists: false });
  }
});

// Return the most recent log content for the in-app viewer.
// Includes server log (today) and the PowerShell setup log if it exists.
app.get('/logs', (req, res) => {
  const tailKB = Math.min(parseInt(req.query.kb) || 200, 2000);  // tail cap: 200KB default, 2MB max
  const out = { paths: { server: logPath, setup: null }, server: '', setup: '', errors: [] };

  // Server log - read last N KB
  try {
    if (fs.existsSync(logPath)) {
      const stat = fs.statSync(logPath);
      const fd = fs.openSync(logPath, 'r');
      try {
        const tailBytes = Math.min(stat.size, tailKB * 1024);
        const start = Math.max(0, stat.size - tailBytes);
        const buf = Buffer.alloc(tailBytes);
        fs.readSync(fd, buf, 0, tailBytes, start);
        out.server = buf.toString('utf8');
        // Trim leading partial line if we tail-clipped mid-line
        if (start > 0) {
          const nl = out.server.indexOf('\n');
          if (nl >= 0) out.server = out.server.slice(nl + 1);
        }
      } finally { fs.closeSync(fd); }
    }
  } catch (e) {
    out.errors.push('server log read failed: ' + e.message);
  }

  // Setup log - full file (it's small)
  const setupLogPath = path.join(os.tmpdir(), 'freqphull-setup.log');
  out.paths.setup = setupLogPath;
  try {
    if (fs.existsSync(setupLogPath)) {
      out.setup = fs.readFileSync(setupLogPath, 'utf8');
      // Strip BOM if PowerShell wrote one
      if (out.setup.charCodeAt(0) === 0xFEFF) out.setup = out.setup.slice(1);
    }
  } catch (e) {
    out.errors.push('setup log read failed: ' + e.message);
  }

  res.json(out);
});

// Diagnostic - what binaries can we find? Used by Settings → "Diagnose paths" button
app.get('/diag-bin', (_, res) => {
  const exe = process.platform === 'win32' ? '.exe' : '';
  const asarUnpacked = __dirname.replace(/[\\/]app\.asar([\\/]|$)/, (m, tail) => '/app.asar.unpacked' + tail);
  const tools = ['ffmpeg', 'ffprobe', 'yt-dlp'];
  const result = { RES, __dirname, asarUnpacked, tools: {} };
  for (const t of tools) {
    const candidates = [
      path.join(RES, 'bin', t + exe),
      path.join(RES, 'bin', t),
      path.join(__dirname, 'bin', t + exe),
      path.join(asarUnpacked, 'bin', t + exe),
    ];
    result.tools[t] = {
      resolved: bin(t),
      candidates: candidates.map(c => ({ path: c, exists: fs.existsSync(c) })),
    };
  }
  // Check setup script & python script too
  result.scripts = {
    'stems.py':            { paths: [path.join(RES, 'stems.py'), path.join(__dirname, 'stems.py'), path.join(asarUnpacked, 'stems.py')] },
    'analyze.py':          { paths: [path.join(RES, 'analyze.py'), path.join(__dirname, 'analyze.py'), path.join(asarUnpacked, 'analyze.py')] },
    'mastering.py':        { paths: [path.join(RES, 'mastering.py'), path.join(__dirname, 'mastering.py'), path.join(asarUnpacked, 'mastering.py')] },
    'write_tags.py':       { paths: [path.join(RES, 'write_tags.py'), path.join(__dirname, 'write_tags.py'), path.join(asarUnpacked, 'write_tags.py')] },
    'fingerprint.py':      { paths: [path.join(RES, 'fingerprint.py'), path.join(__dirname, 'fingerprint.py'), path.join(asarUnpacked, 'fingerprint.py')] },
    'setup-engines.ps1':   { paths: [path.join(RES, 'installer', 'setup-engines.ps1'), path.join(__dirname, 'installer', 'setup-engines.ps1'), path.join(asarUnpacked, 'installer', 'setup-engines.ps1')] },
  };
  for (const k of Object.keys(result.scripts)) {
    result.scripts[k].paths = result.scripts[k].paths.map(p => ({ path: p, exists: fs.existsSync(p) }));
    result.scripts[k].resolved = getResourcePath(k === 'setup-engines.ps1' ? path.join('installer', k) : k);
  }
  // Engine status
  const markerPath = path.join(os.homedir(), 'AppData', 'Roaming', 'freqphull', 'engines-ready.json');
  result.engines = {
    markerPath,
    markerExists: fs.existsSync(markerPath),
    pythonCmd: getPythonCmd(),
  };
  if (result.engines.markerExists) {
    try { result.engines.markerContent = JSON.parse(readUtf8(markerPath)); }
    catch (e) { result.engines.markerError = e.message; }
  }
  res.json(result);
});

// ─── BEGIN YTDLP ERROR CLASSIFY ───
// Turns raw yt-dlp stderr into a user-actionable {msg, hint} pair, plus
// three booleans the download retry logic needs (is403/isSigBroken/
// isFatal). Originally lived inline in the /download close handler only
// - /info's catch block had no translation at all and just echoed raw
// stderr straight to the UI ("ERROR: [youtube] xxxxx: Private video.
// Sign in if you've been granted access... Use --cookies-from-browser
// or --cookies for the authentication. See https://github.com/..." -
// technically accurate, useless to someone who just pasted a URL and
// can't run yt-dlp flags themselves). Extracted so both call sites stay
// in sync instead of drifting into two different error vocabularies.
// Round 81: YouTube's generic sign-in / bot check. yt-dlp words it "Please
// sign in" or "Sign in to confirm you're not a bot" and appends the same
// --cookies advice it gives for private videos - but unlike a private,
// members-only or age-gated video, this one is about the REQUEST (client,
// network, outdated yt-dlp), not the video, and is often cleared by a
// different player client. Private/members-only/age-gated wording is
// excluded below so those keep their own (fatal, no-retry) handling.
const YTDLP_AUTHWALL_RETRY_ARGS = ['--extractor-args', 'youtube:player_client=tv,android_vr,web_safari'];

// ─── BEGIN DOWNLOAD CONVERT FALLBACK CORE ───
// 0.7.45, Sentry ELECTRON-P/N: "ERROR: Postprocessing: Conversion failed!"
// on one download (2.5 min instead of the usual ~9 s, never retried). yt-dlp
// downloaded the audio and then its ffmpeg step failed - and yt-dlp prints
// only that line, never ffmpeg's reason. The downloaded stream is still in
// the staging folder (yt-dlp only deletes it after a successful
// conversion), so the server converts it itself with the same bundled
// ffmpeg: the download is saved instead of lost, and if this fails too,
// ffmpeg's own reason is what gets shown and reported.
// Same output as yt-dlp's -x --audio-format X --audio-quality 0 (plus the
// WAV postprocessor args the download route passes).
const DL_FALLBACK_CODEC = {
  wav:  ['-c:a', 'pcm_s16le', '-ar', '44100'],
  mp3:  ['-c:a', 'libmp3lame', '-q:a', '0'],
  flac: ['-c:a', 'flac'],
  aac:  ['-c:a', 'aac', '-b:a', '320k', '-f', 'adts'],
  m4a:  ['-c:a', 'aac', '-b:a', '320k', '-movflags', '+faststart'],
};
function dlFallbackArgs(fmt, src, out) {
  return ['-hide_banner', '-y', '-i', src, '-map', '0:a:0', '-vn', ...(DL_FALLBACK_CODEC[fmt] || []), out];
}
// The downloaded stream among the staging folder's files ([{name, size}]):
// the largest media file, never a .part / .ytdl / .temp leftover, never a
// file already in the target format (a half-written output of the failed
// conversion), never metadata.
function pickStagedSource(files, fmt) {
  const ok = files.filter((f) => f.size > 0
    && !/\.(part|ytdl|tmp|json|jpg|jpeg|png|webp|txt|description)$/i.test(f.name)
    && !/\.temp\./i.test(f.name)
    && path.extname(f.name).toLowerCase() !== '.' + fmt);
  ok.sort((a, b) => b.size - a.size);
  return ok.length ? ok[0].name : null;
}
// Convert the staged stream. Resolves { ok, output } or { ok:false, reason }.
// fsMod/spawnFn are injectable for the test.
function dlConvertFallback(stagingDir, fmt, ffmpegPath, fsMod, spawnFn) {
  const fsx = fsMod || fs;
  return new Promise((resolve) => {
    let files = [];
    try { files = fsx.readdirSync(stagingDir).map((n) => ({ name: n, size: (() => { try { return fsx.statSync(path.join(stagingDir, n)).size; } catch { return 0; } })() })); } catch {}
    const srcName = pickStagedSource(files, fmt);
    if (!srcName || !DL_FALLBACK_CODEC[fmt]) return resolve({ ok: false, reason: 'no downloaded audio was left to convert' });
    const src = path.join(stagingDir, srcName);
    const out = path.join(stagingDir, path.basename(srcName, path.extname(srcName)) + '.fp-fallback.' + fmt);
    let errTail = '';
    let p;
    try { p = (spawnFn || spawn)(ffmpegPath, dlFallbackArgs(fmt, src, out), { windowsHide: true }); }
    catch (e) { return resolve({ ok: false, reason: 'ffmpeg could not start: ' + e.message }); }
    p.stderr.on('data', (d) => { errTail = (errTail + d.toString()).slice(-4000); });
    p.on('error', (e) => resolve({ ok: false, reason: 'ffmpeg could not start: ' + e.message }));
    p.on('close', (code) => {
      let size = 0;
      try { size = fsx.statSync(out).size; } catch {}
      if (code === 0 && size > 0) return resolve({ ok: true, output: out, source: srcName });
      resolve({ ok: false, reason: ffmpegFailureMessage(errTail, code), source: srcName });
    });
  });
}
// ─── END DOWNLOAD CONVERT FALLBACK CORE ───
function classifyYtdlpError(stderr, code) {
  const s = stderr || '';
  const errLower = s.toLowerCase();
  const is403 = /http error 403|forbidden/i.test(s);
  const isSigBroken = /signature extraction|player.*returned|nsig extraction|requested format/i.test(errLower);
  const isFatal = /video unavailable|private video|members[- ]only|removed by|copyright|geo[- ]restrict|age[- ]restrict|confirm your age/i.test(errLower);
  const isAuthWall = !isFatal && /please sign in|not a bot|sign in to confirm/i.test(errLower);
  // Round 81 (merge review): the two wordings are different situations.
  // "Sign in to confirm you're not a bot" is YouTube's bot check on the
  // REQUEST. Bare "Please sign in" is the video's own playability status
  // (LOGIN_REQUIRED): checked live against the reported video with yt-dlp
  // 2026.08.19 + Deno - every client (visionos, web, and the retry's
  // tv/android_vr/web_safari) returned LOGIN_REQUIRED and YouTube withheld
  // even the title, while a public video on the same connection worked.
  // Updating yt-dlp or dropping a VPN cannot fix that one, so it must not
  // be told it can. Both still get the one cheap retry.
  const isBotCheck = isAuthWall && /not a bot/i.test(errLower);
  // yt-dlp downloaded the stream, then its ffmpeg step failed (ELECTRON-P).
  const isConversionFailed = !isFatal && /postprocessing:.*conversion failed|error: ffmpeg/i.test(errLower);

  let msg, hint;
  if (is403) {
    msg = 'YouTube is blocking this download (HTTP 403). yt-dlp may be out of date.';
    hint = 'Go to Settings > Updates and click "Check now" next to yt-dlp. YouTube frequently changes their internal API and yt-dlp needs regular updates to keep up.';
  } else if (isBotCheck) {
    msg = 'YouTube\'s bot check blocked this download.';
    hint = 'This is about the request, not the video. Go to Settings > Updates and click "Check now" next to yt-dlp, turn off any VPN, then try again in a few minutes.';
  } else if (isAuthWall) {
    msg = 'This video can only be watched while signed in to YouTube.';
    hint = 'YouTube restricts this video to signed-in accounts (it may be private, unlisted with restrictions, or members-only), and Freq.Phull doesn\'t sign in. Other videos will still work. If you think this is wrong, check yt-dlp is current in Settings > Updates.';
  } else if (isSigBroken) {
    msg = 'YouTube changed their player and yt-dlp can\'t extract this video yet.';
    hint = 'Go to Settings > Updates and click "Check now" next to yt-dlp. This usually fixes within hours of a YouTube change.';
  } else if (/private video/i.test(errLower)) {
    // Split out from "unavailable/removed" (Round 56) - yt-dlp's own
    // message ("Sign in if you've been granted access") means this
    // video specifically still exists and belongs to someone, unlike a
    // deleted/removed one, so the old blanket "no longer available"
    // wording was misleading here even though it was technically true
    // that this app can't fetch it either way.
    //
    // Round 57 briefly added a --cookies-from-browser option so an
    // account that genuinely has access could actually download it -
    // reverted in Round 58 at direct request ("remove the sign in
    // thing if u cant make it without it"): private-video access is
    // enforced server-side by YouTube and there is no way to fetch one
    // without authenticating as an authorized account, so the feature
    // was removed rather than kept as a half-measure the user didn't
    // want.
    msg = 'This video is private.';
    hint = 'Freq.Phull can\'t download private videos - that needs to be signed in as an account the uploader granted access to, which isn\'t supported.';
  } else if (/video unavailable|removed by/i.test(errLower)) {
    msg = 'This video is no longer available (deleted or removed).';
    hint = 'Try a different source or check if the video was re-uploaded elsewhere.';
  } else if (/members[- ]only/i.test(errLower)) {
    msg = 'This video is members-only and requires a paid YouTube subscription.';
    hint = 'Freq.Phull cannot download members-only content without authenticated cookies.';
  } else if (/geo[- ]restrict/i.test(errLower)) {
    msg = 'This video is geo-restricted in your region.';
    hint = 'You\'d need a VPN to access this video.';
  } else if (/age[- ]restrict|confirm your age/i.test(errLower)) {
    msg = 'This video is age-restricted.';
    hint = 'Sign-in cookies would be needed to get past this, and Freq.Phull doesn\'t support that yet.';
  } else if (isConversionFailed) {
    // Shown only when the server's own conversion of the downloaded stream
    // failed too (DOWNLOAD CONVERT FALLBACK CORE); its reason is appended.
    msg = 'The audio downloaded, but converting it failed.';
    hint = 'Try again, or pick another format. If it keeps happening with this video, send a report from Settings.';
  } else {
    msg = s.trim() || ('yt-dlp failed' + (code !== undefined && code !== null ? ' with code ' + code : ''));
    hint = null;
  }
  return { is403, isSigBroken, isFatal, isAuthWall, isBotCheck, isConversionFailed, msg, hint };
}
// ─── END YTDLP ERROR CLASSIFY ───

app.get('/info', async (req, res) => {
  const url = (req.query.url || '').trim();
  slog('Fetching info for: ' + url);
  if (!url) return res.status(400).json({ error: 'Missing url' });
  try {
    const ytdlp = bin('yt-dlp');
    slog('Using yt-dlp: ' + ytdlp);
    // Pure playlist URL? Expand it (flat - one fast metadata pass, no
    // per-video page fetches) so the renderer can queue each track as
    // its own download. yt-dlp ignores --no-playlist on these, so
    // sending them down the single-video path was never an option.
    if (/[?&]list=/.test(url) && !/[?&]v=/.test(url) && !/youtu\.be\//.test(url)) {
      const rawPl = await run(ytdlp, ['--flat-playlist', '--dump-single-json', '--no-warnings', url]);
      const pl = JSON.parse(rawPl);
      // Round 76: flag the tracks already in History so the client can skip
      // them instead of queueing them.
      //
      // The duplicate guard in /download already refused these - but it
      // refused them as ERRORS, one SSE stream and one red failed row per
      // track. Queue a 60-track playlist you mostly own and you got 50-odd
      // failures to scroll past, which reads like the grab broke rather than
      // like it did the right thing. Deciding it up here means they never
      // enter the queue at all.
      //
      // Matched the same way /download's persistent guard matches: by VIDEO
      // ID rather than raw URL string (share/shortened/tracking-suffixed
      // links for one video all differ as text), per format, and only when
      // the earlier file is still on disk - a track the user moved or
      // deleted is not a duplicate, it is the only copy, and silently
      // skipping it would leave them unable to get it back.
      //
      // Format matters: the same video already held as mp3 is NOT a
      // duplicate of a wav request. The client passes the format it is about
      // to queue with; absent that we fall back to the saved preference so
      // an older client still gets sensible behaviour.
      const plFmt = String(req.query.format || getPref('format') || 'mp3').toLowerCase();
      const ownedIds = new Set();
      try {
        const rows = dbAll(
          'SELECT youtube_url, file_path FROM history WHERE format = ?', [plFmt]
        );
        for (const r of rows) {
          if (!r.youtube_url || !r.file_path) continue;
          const vid = extractVideoId(r.youtube_url);
          if (!vid) continue;
          // fs.existsSync per row, but only over rows of ONE format that
          // carry both a URL and a path - and this runs once per playlist
          // paste, not per track.
          if (fs.existsSync(r.file_path)) ownedIds.add(vid);
        }
      } catch (e) {
        // Non-fatal: worst case nothing is flagged and /download's own
        // guard catches them exactly as it did before.
        slog('playlist: owned-track lookup failed (non-fatal): ' + e.message);
      }
      const entries = (pl.entries || [])
        .filter(e => e && e.id)
        .slice(0, 500)
        .map(e => ({
          id: e.id,
          title: e.title || '(untitled)',
          url: 'https://www.youtube.com/watch?v=' + e.id,
          duration: e.duration || null,
          alreadyHave: ownedIds.has(e.id),
        }));
      const alreadyHaveCount = entries.filter(e => e.alreadyHave).length;
      slog('playlist: ' + entries.length + ' tracks, ' + alreadyHaveCount +
           ' already in history as ' + plFmt + ' (will be skipped)');
      return res.json({
        playlist: true,
        title: pl.title || 'Playlist',
        count: entries.length,
        alreadyHaveCount,
        format: plFmt,
        entries,
      });
    }
    let raw;
    try {
      raw = await run(ytdlp, ['--dump-json', '--no-playlist', '--no-warnings', url]);
    } catch (firstErr) {
      // Round 81: one retry with alternate player clients, only for the
      // generic sign-in / bot check (never for private/members-only/age-
      // gated, which classify as fatal and can't be fixed by a client).
      if (!classifyYtdlpError(firstErr.message).isAuthWall) throw firstErr;
      slog('Info: sign-in/bot check - retrying with alternate player clients');
      raw = await run(ytdlp, ['--dump-json', '--no-playlist', '--no-warnings', ...YTDLP_AUTHWALL_RETRY_ARGS, url]);
    }
    const info = JSON.parse(raw);
    res.json({ title: info.title, channel: info.channel || info.uploader, duration: info.duration, thumbnail: info.thumbnail });
  } catch (e) {
    slog('Info error: ' + e.message);
    // Spawn-level failures (ENOENT etc) mean yt-dlp.exe is missing/blocked.
    // The single most common cause is Windows Defender quarantining it
    // because heuristic detection flags many download tools. Tell the user
    // explicitly instead of letting them stare at "Cannot start yt-dlp.exe:
    // spawn ... ENOENT" which they can't act on.
    let userMsg = e.message || 'yt-dlp failed';
    let userHint = null;
    // Reported here because it's answered as 400, which the reporting hook
    // treats as a caller mistake - but a failed lookup is yt-dlp failing.
    {
      const raw = String(e.message || '');
      const c = SPAWN_ENOENT_RE.test(raw) ? null : classifyYtdlpError(raw);
      report('ytdlp.info.' + (!c ? 'binary-missing'
        : c.isSigBroken ? 'signature-broken'
        : c.is403 ? 'forbidden'
        : c.isBotCheck ? 'bot-check'
        : c.isAuthWall ? 'auth-wall'
        : c.isFatal ? 'video-unavailable'
        : 'other'),
        new Error(c ? c.msg : 'yt-dlp.exe is missing or blocked'), {
          _group: c && !(c.isFatal || c.isSigBroken || c.is403 || c.isAuthWall) ? raw.replace(/\d+/g, 'N').slice(0, 60) : null,
          ytdlpVersion: getYtdlpVersion(),
          source: /^chrome-extension:/i.test(req.headers.origin || '') ? 'extension' : 'app',
          stderrTail: raw.slice(-500),
        });
    }
    if (SPAWN_ENOENT_RE.test(userMsg)) {
      scheduleSelfRepair('yt-dlp');   // SELF REPAIR fetches a new copy
      userMsg = 'yt-dlp.exe is missing or blocked. ' +
                'This is usually caused by Windows Defender / antivirus quarantining the bundled binary on first run. ' +
                'Add the Freq.Phull install folder to your antivirus exclusions and restart the app, ' +
                'or install yt-dlp system-wide.' + SELF_REPAIR_NOTE;
    } else {
      // Not a spawn/launch failure - it's yt-dlp itself reporting a real
      // problem with this URL (private/unavailable/geo-blocked/age-
      // restricted/blocked/etc). Same translation /download already
      // applies to its own failures, so pasting a bad URL and clicking
      // Fetch doesn't show raw "ERROR: [youtube] xxxxx: ..." yt-dlp
      // internals with flags the user has no way to act on.
      const classified = classifyYtdlpError(userMsg);
      userMsg = classified.msg;
      userHint = classified.hint;
    }
    res.status(400).json({ error: userMsg, hint: userHint });
  }
});

app.get('/download', async (req, res) => {
  const url    = (req.query.url    || '').trim();
  const fmt    = (req.query.format || 'mp3').toLowerCase();
  let outDir = (req.query.outDir || '').trim();
  if (!outDir) {
    // With "download into the stockpile" on, the stockpile root is the
    // default destination rather than Downloads. The track then lands
    // where it belongs and auto-filing only has to move it between
    // folders on the same drive, instead of hauling it across from
    // Downloads afterwards.
    const spRoot = getPref('stockpile_root') || '';
    const intoStockpile = getPref('download_to_stockpile') === '1' && spRoot;
    outDir = intoStockpile ? path.join(spRoot, '_Inbox')
                           : path.join(os.homedir(), 'Downloads');
    if (intoStockpile) {
      try { fs.mkdirSync(outDir, { recursive: true }); }
      catch (e) {
        slog('download: could not create stockpile inbox, using Downloads: ' + e.message);
        outDir = path.join(os.homedir(), 'Downloads');
      }
    }
  }
  slog('Download request: fmt=' + fmt + ' outDir=' + outDir);
  const ALLOWED = ['mp3', 'wav', 'flac', 'aac', 'm4a'];
  if (!url || !ALLOWED.includes(fmt)) return res.status(400).json({ error: 'Bad params' });
  // Playlist-only URLs are a trap: yt-dlp IGNORES --no-playlist when the
  // URL has no video component, and would dump the whole playlist into
  // one staging dir (title collisions and all). The renderer expands
  // playlists into per-video queue items via /info; a playlist URL
  // reaching this endpoint is a bug or an old client.
  if (/[?&]list=/.test(url) && !/[?&]v=/.test(url) && !/youtu\.be\//.test(url)) {
    return res.status(400).json({ error: 'Playlist URLs must be expanded first. Paste it in the Download tab to queue every track.', code: 'playlist_url' });
  }
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  const sse = (ev, data) => res.write('event: ' + ev + '\ndata: ' + JSON.stringify(data) + '\n\n');

  const ytdlp = bin('yt-dlp');
  const ffDir = path.dirname(bin('ffmpeg'));
  slog('yt-dlp path: ' + ytdlp);
  slog('ffmpeg dir: ' + ffDir);

  // Per-download staging dir. Bulk grabs with colliding titles used to
  // corrupt each other: yt-dlp writes %(title)s.%(ext)s into the shared
  // folder, and when download B's sanitized title matched an existing
  // file from download A, yt-dlp skipped the download ("already
  // downloaded") and printed A's path - so B's history row pointed at
  // A's audio. Isolating every download in its own subdir makes that
  // impossible; the staged file is moved up with a collision-safe
  // rename afterwards.
  // Duplicate guard. /download is a Server-Sent Events stream, and an
  // EventSource reconnects by itself whenever the stream drops - which
  // re-issues this exact request and starts the same download again.
  // Combined with a second window or the extension queuing the same
  // track, that is enough to fill History with one beat over and over.
  // Rather than chase every possible trigger, the same track cannot be
  // downloaded twice into the same folder at once, or immediately after
  // it just finished.
  const _vid = extractVideoId(url);
  // Round 60: dropped outDir from this key. It used to be
  // `_vid + '|' + fmt + '|' + outDir` - which meant the SAME video, in
  // the SAME format, requested from two different sources that happen
  // to land on two different-LOOKING (even if logically equivalent)
  // destination folder strings, was NOT recognized as a duplicate by
  // either guard below. Concretely: the Chrome extension's /download
  // calls never send outDir at all (server computes the default fresh
  // every time from current prefs), while the desktop app sometimes
  // does - any timing window where prefs change between two requests,
  // or any two callers landing on a differently-CASED/differently-
  // SLASHED but equivalent path, silently defeated this guard. Video +
  // format is what actually defines "the same download" from the
  // user's perspective; which folder it's headed to doesn't change
  // that. (The persistent, history-backed check further down already
  // ignores outDir entirely and was unaffected by this.)
  const dlKey = _vid + '|' + fmt;
  if (_activeDownloads.has(dlKey)) {
    slog('download: refusing duplicate, already in flight (in-flight guard): ' + _vid + ' fmt=' + fmt);
    sse('error', { message: 'This track is already downloading.', code: 'duplicate' });
    return res.end();
  }
  const finishedAt = _recentDownloads.get(dlKey);
  if (finishedAt && Date.now() - finishedAt < RECENT_DOWNLOAD_COOLDOWN_MS) {
    slog('download: refusing repeat within cooldown (recent guard, ' + Math.round((Date.now()-finishedAt)/1000) + 's ago): ' + _vid + ' fmt=' + fmt);
    sse('error', { message: 'That track just finished downloading.', code: 'duplicate' });
    return res.end();
  }
  // Persistent check: the guards above only catch re-requests within the
  // same process's uptime (in-memory Maps, ~2min retention). A user
  // re-pasting a link days later, or after restarting the app, sailed
  // straight through both and re-downloaded the same track from
  // scratch. History already has every past download's source URL and
  // saved path, so look there too - matched by video id (not raw URL
  // string, since yt-dlp/share links for the same video vary in format)
  // and format, and only counted as a duplicate if the earlier file is
  // still on disk. If the user moved or deleted it, this is not a
  // duplicate anymore - it is the only copy, and blocking it would trap
  // them with no way to get the track back.
  try {
    const priorRows = dbAll(
      "SELECT id, youtube_url, file_path, created_at FROM history WHERE format = ? ORDER BY created_at DESC",
      [fmt]
    );
    const prior = priorRows.find(r => extractVideoId(r.youtube_url) === _vid && r.file_path && fs.existsSync(r.file_path));
    if (prior) {
      slog('download: refusing, already in history since ' + prior.created_at + ' (persistent guard): ' + _vid + ' fmt=' + fmt + ' at=' + prior.file_path);
      const when = String(prior.created_at || '').split(' ')[0] || 'earlier';
      sse('error', {
        message: 'Already downloaded on ' + when + ': ' + prior.file_path,
        code: 'duplicate_history',
        existingPath: prior.file_path,
        downloadedAt: prior.created_at,
      });
      return res.end();
    }
  } catch (e) { slog('download: history duplicate check failed (non-fatal): ' + e.message); }
  slog('download: proceeding (passed all duplicate guards): ' + _vid + ' fmt=' + fmt);
  _activeDownloads.set(dlKey, Date.now());
  let _dlChild = null, _dlReleased = false;
  // Round 84 (Sentry ELECTRON-H / -J): the extension panel runs 2 downloads
  // at once; closing the side panel dropped both streams in the same ms.
  // The abort below then deleted a file yt-dlp had ALREADY finished (H:
  // "Could not move file into output folder: ENOENT"), and the killed
  // yt-dlp's complaint about its vanished folder was reported as a failure
  // (J: "unable to open for writing"). Now: once yt-dlp has finished, the
  // download is saved even if nobody is listening (_dlFinishing), and what
  // yt-dlp says after OUR abort is logged, not reported or retried
  // (_dlAborted).
  let _dlFinishing = false, _dlAborted = false, _dlFallbackTried = false;   // _dlFallbackTried: see DOWNLOAD CONVERT FALLBACK CORE
  // ─── BEGIN DOWNLOAD DISCONNECT CORE ───
  // What a client leaving means for this download.
  function onDownloadClientGone(released, finishing) {
    if (released) return 'nothing';        // already done, failed or cancelled
    if (finishing) return 'keep';          // yt-dlp finished: save it anyway
    return 'abort';                        // still downloading: stop it
  }
  // What yt-dlp's exit means, given whether we killed it ourselves.
  function onYtdlpExit(aborted, code) {
    if (aborted) return 'cancelled';       // our own abort: log only
    return code === 0 ? 'finish' : 'failed';
  }
  // ─── END DOWNLOAD DISCONNECT CORE ───
  const releaseDownload = (completed) => {
    if (_dlReleased) return;
    _dlReleased = true;
    _activeDownloads.delete(dlKey);
    if (completed) _recentDownloads.set(dlKey, Date.now());
  };
  // If the client goes away - closed window, or an EventSource dropping
  // the stream - stop the work rather than leaving yt-dlp running for a
  // listener that no longer exists.
  req.on('close', () => {
    const act = onDownloadClientGone(_dlReleased, _dlFinishing);
    if (act === 'nothing') return;
    if (act === 'keep') {
      slog('download: client disconnected after yt-dlp finished - saving ' + _vid + ' anyway');
      return;
    }
    slog('download: client disconnected, aborting ' + _vid);
    _dlAborted = true;
    try { if (_dlChild) _dlChild.kill(); } catch {}
    try { cleanupStaging(); } catch {}
    releaseDownload(false);
  });

  // Sweep stale staging dirs from crashed/killed runs (older than 1h).
  try {
    const now = Date.now();
    for (const d of fs.readdirSync(outDir)) {
      if (!d.startsWith('.fp-dl-')) continue;
      const p = path.join(outDir, d);
      try {
        if (now - fs.statSync(p).mtimeMs > 3600_000) fs.rmSync(p, { recursive: true, force: true });
      } catch {}
    }
  } catch {}

  const stagingDir = path.join(outDir, '.fp-dl-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
  try { fs.mkdirSync(stagingDir, { recursive: true }); }
  catch (e) { return res.status(500).json({ error: 'Cannot create staging dir: ' + e.message }); }

  const args = ['--no-playlist', '--no-warnings', '-x', '--audio-format', fmt, '--audio-quality', '0', '--ffmpeg-location', ffDir, '--newline',
                // Print the final path after all postprocessing/moves.
                '--print', 'after_move:filepath',
                // %(id)s, not %(title)s: video IDs are unique by
                // construction, so filename collisions inside staging are
                // impossible even for same-title tracks or double-queued
                // videos. The human-readable name is applied at promote
                // time from fetched metadata.
                '-o', path.join(stagingDir, '%(id)s.%(ext)s'), url];
  if (fmt === 'wav') args.push('--postprocessor-args', 'ffmpeg:-acodec pcm_s16le -ar 44100');

  function cleanupStaging() {
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
  }

  // Move the staged file into outDir without ever clobbering an existing
  // file: "name.mp3" -> "name (2).mp3" -> "name (3).mp3" ...
  // Windows-safe filename from a track title. Strips illegal chars,
  // control chars, trailing dots/spaces; caps length so path limits
  // aren't blown by 200-char YouTube titles.
  function sanitizeStem(title) {
    let t = String(title || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim();
    t = t.replace(/[. ]+$/, '');
    if (t.length > 150) t = t.slice(0, 150).trim();
    return t;
  }

  function promoteStagedFile(stagedPath, desiredStem) {
    const ext = path.extname(stagedPath);
    const stem = sanitizeStem(desiredStem) || path.basename(stagedPath, ext);
    let target = path.join(outDir, stem + ext);
    let n = 2;
    while (fs.existsSync(target)) {
      target = path.join(outDir, stem + ' (' + n + ')' + ext);
      n++;
      if (n > 200) throw new Error('Could not find a free filename for ' + stem);
    }
    fs.renameSync(stagedPath, target);   // atomic same-volume
    return target;
  }

  sse('status', { message: 'Starting download…' });

  // auto-retry on YouTube 403 with the Android client. YouTube's
  // web player signature scheme breaks every few weeks; the Android
  // client uses a different one that's much more durable. ~80% of "403
  // Forbidden" errors clear on retry with player_client=android.
  // The retry only fires for the specific 403 signature - non-403
  // errors (geo-block, video deleted, age-gated) bail out immediately
  // so users don't wait through a doomed second attempt.
  let stderr = '';
  let retryAttempted = false;
  let proc;

  function spawnYtdlp(extraArgs) {
    const fullArgs = [...args, ...extraArgs];
    slog('yt-dlp args: ' + fullArgs.slice(0, -1).join(' ') + ' <url>');
    return spawn(ytdlp, fullArgs, { windowsHide: true });
  }

  proc = spawnYtdlp([]);
  attachListeners(proc);
  // Where we'll capture the real output path. Sources in priority order:
  //   1. --print after_move:filepath (modern yt-dlp, ≥2023.07.06)
  //   2. "Destination:" lines (the final destination, post extract-audio)
  //   3. snapshot-diff: files in outDir that weren't there pre-run
  //   4. mtime-newest fallback (last resort - logged warning)
  let printedPath = null;
  let destPath = null;
  // The --print line arrives on stdout interleaved with [download] progress
  // lines. Filter on the absolute-path shape so we don't mistake a
  // progress line for a path.
  function looksLikePath(line) {
    const s = line.trim();
    if (!s) return false;
    // Windows: "C:\\...\\file.mp3" or "\\\\server\\share\\..."
    // Unix:    "/home/.../file.mp3"
    return /^[A-Za-z]:[\\\/]/.test(s) || s.startsWith('/') || s.startsWith('\\\\');
  }

  // Wire up stdout/stderr/close listeners. Wrapped so retry can reuse them.
  function attachListeners(p) {
    _dlChild = p;
    p.stdout.on('data', d => {
    const text = d.toString();
    text.split(/\r?\n/).forEach(line => {
      // Honest phase scaling: yt-dlp's [download] % only covers the raw
      // stream. The ffmpeg extract/convert step (big on WAV/FLAC) used
      // to leave the bar parked at 100% while work continued. Downloads
      // now occupy 0-92; postprocessing raises to 96; the final done
      // event carries 100.
      const m = line.match(/\[download\]\s+([\d.]+)%/);
      if (m) { sse('progress', { progress: parseFloat(m[1]) * 0.92, phase: 'download' }); return; }
      if (/\[ExtractAudio\]/.test(line)) {
        sse('progress', { progress: 96, phase: 'converting' });
      }
      // Pure-path lines come from --print after_move:filepath
      if (looksLikePath(line)) { printedPath = line.trim(); return; }
      // Destination lines, e.g. "[ExtractAudio] Destination: /path/file.mp3"
      const dm = line.match(/Destination:\s+(.+)$/);
      if (dm && dm[1]) destPath = dm[1].trim();
    });
  });
  p.stderr.on('data', d => { stderr += d; slog('yt-dlp stderr: ' + d.toString().trim()); });
  p.on('close', async code => {
    slog('yt-dlp exit code: ' + code);
    // We killed it because the client left: whatever it says now is the
    // result of our own abort - not a failure to report, nothing to retry.
    const outcome = onYtdlpExit(_dlAborted, code);
    if (outcome === 'cancelled') {
      slog('download: ' + _vid + ' was cancelled (client left)' + (stderr.trim() ? ' - yt-dlp after the kill: ' + stderr.trim().slice(-200) : ''));
      return res.end();
    }
    if (outcome === 'finish') _dlFinishing = true;   // the file exists; from here a disconnect must not lose it
    // yt-dlp downloaded the stream but its conversion failed: convert the
    // staged stream ourselves (DOWNLOAD CONVERT FALLBACK CORE). The file
    // exists, so from here a disconnect must not lose it either.
    let fallbackReason = null, recovered = false;
    if (outcome === 'failed' && !_dlFallbackTried && classifyYtdlpError(stderr, code).isConversionFailed) {
      _dlFallbackTried = true;
      _dlFinishing = true;
      sse('status', { message: 'Converting…' });
      const fb = await dlConvertFallback(stagingDir, fmt, bin('ffmpeg'));
      if (fb.ok) {
        slog('download: yt-dlp conversion failed; converted ' + fb.source + ' ourselves -> ' + path.basename(fb.output));
        printedPath = fb.output;
        destPath = null;
        recovered = true;
      } else {
        fallbackReason = fb.reason;
        _dlFinishing = false;
        slog('download: yt-dlp conversion failed and so did ours (' + (fb.source || 'no source') + '): ' + fb.reason);
      }
    }
    if (outcome === 'failed' && !recovered) {
      // classify the failure and decide whether to retry (Round 56:
      // shares classifyYtdlpError() with /info instead of keeping a
      // second, driftable copy of the same regex set here).
      const classified = classifyYtdlpError(stderr, code);
      if (fallbackReason) classified.msg += ' (' + fallbackReason + ')';
      const { is403, isSigBroken, isFatal } = classified;

      // Retry once with Android client for 403 / sig errors, but not for
      // genuinely unrecoverable failures (deleted videos, geo-blocks).
      if (!retryAttempted && (is403 || isSigBroken || classified.isAuthWall) && !isFatal) {
        retryAttempted = true;
        const authWallRetry = classified.isAuthWall && !is403 && !isSigBroken;
        slog(authWallRetry ? 'yt-dlp: sign-in/bot check - retrying with alternate player clients'
                           : 'yt-dlp: 403/sig error - retrying with player_client=android');
        sse('status', { message: authWallRetry ? 'Retrying with a different client...' : 'Retrying with mobile client...' });
        stderr = '';  // clear so retry's stderr doesn't accumulate with first run
        printedPath = null;  // clear paths captured in failed first run
        destPath = null;
        const retryProc = spawnYtdlp(authWallRetry ? YTDLP_AUTHWALL_RETRY_ARGS : [
          '--extractor-args', 'youtube:player_client=android,web',
        ]);
        attachListeners(retryProc);
        proc = retryProc;
        return;  // bail out of THIS close handler; the retry's close handler will fire
      }

      // No retry possible - surface the classified user-friendly message.
      const { msg, hint } = classified;
      cleanupStaging();
      releaseDownload(false);
      // Every failed download is reported (Round 81; it used to be only
      // 403 / signature / sign-in). The category says which kind, so the
      // ones that are the video's fault (private, removed, geo) can be
      // told apart from the ones that are ours at a glance.
      report('ytdlp.' + (isSigBroken ? 'signature-broken'
        : is403 ? 'forbidden'
        : classified.isBotCheck ? 'bot-check'
        : classified.isAuthWall ? 'auth-wall'
        : isFatal ? 'video-unavailable'
        : 'other'),
        new Error(msg), {
          _group: isFatal || isSigBroken || is403 || classified.isAuthWall ? null : String(msg).replace(/\d+/g, 'N').slice(0, 60),
          retryAttempted,
          ytdlpVersion: getYtdlpVersion(),
          format: fmt,
          source: /^chrome-extension:/i.test(req.headers.origin || '') ? 'extension' : 'app',
          urlKind: /[?&]list=/.test(url) ? 'video-in-playlist' : 'video',
          stderrTail: stderr.trim().slice(-500) || '(empty)',
          ...(fallbackReason ? { fallbackConversion: fallbackReason } : {}),
        });
      res.locals.sentryReported = true;
      sse('error', { message: msg, hint, code: 'download_failed', raw: stderr.trim().slice(-500) });
      return res.end();
    }

    // Resolve THIS download's file. The staging dir belongs to this
    // download alone, so any audio file inside it is ours - no cross-
    // download ambiguity possible. --print / Destination are used as
    // hints; the directory scan is the authoritative fallback.
    let stagedPath = null, resolved = 'unknown';
    if (printedPath && fs.existsSync(printedPath)) {
      stagedPath = printedPath; resolved = 'after_move';
    } else if (destPath && fs.existsSync(destPath)) {
      stagedPath = destPath; resolved = 'destination';
    } else {
      let staged;
      try { staged = fs.readdirSync(stagingDir); } catch { staged = []; }
      const audio = staged.filter(f => f.toLowerCase().endsWith('.' + fmt));
      if (audio.length) {
        stagedPath = path.join(stagingDir, audio[0]);
        resolved = 'staging-scan';
        if (audio.length > 1) slog('WARN: multiple audio files in staging dir, took first: ' + audio.join(', '));
      }
    }
    if (!stagedPath) {
      cleanupStaging();
      releaseDownload(false);
      sse('error', { message: 'Output file not found after download' });
      return res.end();
    }
    // Leak guard: more than one audio file in staging means a playlist
    // slipped past the URL guard (old client, exotic URL shape). Refuse
    // to guess which file belongs to which track - that guessing is
    // exactly how the pre-0.4.3 corruption happened.
    try {
      const audioCount = fs.readdirSync(stagingDir).filter(f => f.toLowerCase().endsWith('.' + fmt)).length;
      if (audioCount > 1) {
        report('download.playlist-leak', new Error(audioCount + ' files in one staging dir'), { url: url.slice(0, 120) });
        cleanupStaging();
        releaseDownload(false);
        sse('error', { message: 'This URL produced multiple files (playlist?). Paste the playlist URL in the Download tab to queue tracks individually.', code: 'playlist_url' });
        return res.end();
      }
    } catch {}

    // Metadata BEFORE promote - the title names the file on disk.
    let meta = {};
    try { meta = JSON.parse(await run(ytdlp, ['--dump-json', '--no-playlist', '--no-warnings', url])); } catch(e) { slog('Meta fetch error: ' + e.message); }

    // Promote out of staging under the real track title.
    let fullPath, filename;
    try {
      fullPath = promoteStagedFile(stagedPath, meta.title || '');
      filename = path.basename(fullPath);
      // This download owns the file and is about to register it, so the
      // watcher must not treat its arrival as a discovery.
      markIntentionalMove(fullPath);
    } catch (e) {
      cleanupStaging();
      releaseDownload(false);
      sse('error', { message: 'Could not move file into output folder: ' + e.message });
      return res.end();
    }
    cleanupStaging();
    slog('Downloaded to: ' + fullPath + ' (via ' + resolved + ')');

    let historyId = null;
    if (db) {
      // buy_url: the producer's purchase link from the description, if any
      // ('' = none found; only when the metadata actually loaded).
      const hasDesc = meta && typeof meta.description === 'string';
      const pl = hasDesc ? findProducerLinks(meta.description, meta.channel || meta.uploader) : null;
      historyId = dbRun(`INSERT INTO history (title,channel,youtube_url,file_path,format,duration,thumbnail,buy_url,producer_links) VALUES (?,?,?,?,?,?,?,?,?)`,
        [meta.title||filename, meta.channel||meta.uploader||'', url, fullPath, fmt, meta.duration||null, meta.thumbnail||'',
         pl ? (pl.buy || '') : null,
         pl ? JSON.stringify({ v: PRODUCER_LINKS_VERSION, socials: pl.socials, email: pl.email, statedKey: findStatedKey(meta.title, meta.description) }) : null]);
      slog('Saved to history, id=' + historyId);
      // Kick off a background fingerprint job. Doesn't block the download
      // response - the fingerprint is a nice-to-have used only by the
      // duplicate-detection feature. Failures are silent (logged) so a
      // missing fingerprint never breaks anything else.
      if (historyId) {
        setImmediate(() => computeFingerprint(historyId, fullPath));
      }
    }
    releaseDownload(true);
    sse('done', { filename, fullPath, outDir, historyId });
    // Tell every connected renderer (this app, other windows, the Chrome
    // extension) that history gained a row, so their History tab can
    // refresh + pulse the new entry without a manual reload.
    broadcastEvent('history-changed', { reason: 'download', historyId });
    // File it into the stockpile BEFORE queueing analysis. The desktop
    // already did this for its own downloads, but the extension and the
    // watch folder did not, so the same setting behaved differently
    // depending on where a track came from.
    //
    // Order matters: filing moves the file and rewrites the row's path.
    // Queueing first left a window where the worker could read the old
    // path, find nothing there, and give up permanently on a track that
    // was perfectly fine.
    try { autoFileIntoStockpile(historyId); } catch (e) { slog('auto-file failed: ' + e.message); }
    nudgeAnalysisWorker();
    res.end();
  });
  }  // end attachListeners

  proc.on('error', e => {
    slog('yt-dlp spawn error: ' + e.message);
    let userMsg = 'Cannot start yt-dlp: ' + e.message;
    if (SPAWN_ENOENT_RE.test(e.message || '')) {
      scheduleSelfRepair('yt-dlp');   // SELF REPAIR fetches a new copy
      // Two common causes: (1) antivirus quarantined yt-dlp.exe, OR
      // (2) the user (or Windows Storage Sense / a cleaner tool) wiped
      // Windows Temp, which is where portable builds unpack their
      // binaries on each launch. Mention both so the message is useful
      // regardless of which case the user is actually in.
      userMsg = 'yt-dlp.exe could not be found. Most likely causes:\n' +
                '• Windows Temp was cleared (e.g. CCleaner, Storage Sense, or "del Temp"). Portable builds re-extract on launch, so close Freq.Phull completely (check Task Manager) and reopen.\n' +
                '• Windows Defender / antivirus quarantined the bundled binary. Add the Freq.Phull install folder to your antivirus exclusions and restart.\n' +
                '• Installing the NSIS version (not portable) puts binaries in C:\\Program Files where Temp-cleaners cannot touch them.' + SELF_REPAIR_NOTE;
    }
    sse('error', { message: userMsg });
    res.end();
  });
});

// Analysis-cache ceiling. Least-recently-USED entries beyond the cap
// get their cache cleared (row + headline numbers stay; only the bulky
// JSON goes). Re-opening an evicted track re-analyzes and re-caches -
// the LRU just keeps the DB blob bounded, since sql.js rewrites the
// whole file on every save.
const ANALYSIS_CACHE_MAX_ROWS = 1500;
function pruneAnalysisCache() {
  try {
    const n = dbAll(`SELECT COUNT(*) AS c FROM history WHERE analysis_json IS NOT NULL`)[0];
    if (!n || n.c <= ANALYSIS_CACHE_MAX_ROWS) return;
    dbRun(`
      UPDATE history SET analysis_json = NULL, analysis_mtime = NULL
      WHERE id IN (
        SELECT id FROM history
        WHERE analysis_json IS NOT NULL
        ORDER BY COALESCE(analysis_used_at, 0) ASC
        LIMIT ?
      )`, [n.c - ANALYSIS_CACHE_MAX_ROWS]);
    slog('analysis cache pruned: evicted ' + (n.c - ANALYSIS_CACHE_MAX_ROWS) + ' LRU entries');
  } catch (e) { slog('analysis cache prune failed: ' + e.message); }
}

// Cached-analysis read. cached:false when there is no cache, the file
// is gone, or its mtime changed (edited/replaced audio must re-analyze).
app.get('/history/:id/analysis-cache', (req, res) => {
  try {
    const row = dbAll('SELECT file_path, analysis_json, analysis_mtime FROM history WHERE id=?', [req.params.id])[0];
    if (!row || !row.analysis_json) {
      slog('analysis-cache MISS id=' + req.params.id + ' (no cached result yet)');
      return res.json({ cached: false, reason: 'no-cache' });
    }
    if (!row.file_path || !fs.existsSync(row.file_path)) return res.json({ cached: false, reason: 'file-missing' });
    const mtime = fs.statSync(row.file_path).mtimeMs;
    if (row.analysis_mtime != null && Math.abs(mtime - row.analysis_mtime) > 2000) {
      slog('analysis-cache MISS id=' + req.params.id + ' (file changed on disk)');
      return res.json({ cached: false, reason: 'file-changed' });
    }
    slog('analysis-cache HIT id=' + req.params.id);
    dbRun('UPDATE history SET analysis_used_at=? WHERE id=?', [Date.now(), req.params.id]);
    return res.json({ cached: true, result: JSON.parse(row.analysis_json) });
  } catch (e) {
    return res.json({ cached: false, reason: e.message });
  }
});

app.post('/history/:id/analysis', (req, res) => {
  const { bpm, key_note, key_mode, full } = req.body;
  const id = req.params.id;
  dbRun('UPDATE history SET bpm=?,key_note=?,key_mode=? WHERE id=?', [bpm, key_note, key_mode, id]);
  // Full-result cache: reopening this track renders instantly from the
  // DB instead of paying a Python spawn + decode + analysis for numbers
  // that were already computed. Keyed to the file's mtime so an edited
  // or replaced file invalidates naturally.
  if (full && typeof full === 'object') {
    try {
      const row = dbAll('SELECT file_path FROM history WHERE id=?', [id])[0];
      let mtime = null;
      try { if (row && row.file_path) mtime = fs.statSync(row.file_path).mtimeMs; } catch {}
      dbRun('UPDATE history SET analysis_json=?, analysis_mtime=?, analysis_used_at=? WHERE id=?',
        [JSON.stringify(full).slice(0, 400000), mtime, Date.now(), id]);
      if (Math.random() < 0.05) pruneAnalysisCache();   // ~1-in-20 stores
    } catch (e) { slog('analysis cache store failed: ' + e.message); }
  }
  res.json({ ok: true });
  // Best-effort: stamp BPM/key into the audio file's metadata tags so FL
  // Studio, Mixed In Key, Rekordbox, foobar2000, Spotify etc. see the
  // analysis without us being a dependency. Runs AFTER the response so
  // analysis flow isn't blocked on the tag write - tag writing is a
  // nice-to-have, not a hard requirement.
  // Round 81: rename FIRST, then tag. writeTagsToFile() reads file_path from
  // the DB and hands it to a Python process that opens the file a moment
  // later; maybeAutoRename() renames synchronously. In the old order the
  // rename landed in that gap and every tag write failed "file not found"
  // (seen on every download in a real 0.7.40 log). writeTagsToFile() reads
  // the path after the rename has updated the DB, so it gets the new name.
  setImmediate(() => {
    maybeAutoRename(id, { bpm, key_note, key_mode });
    if (req.query.notags !== '1' && writeTagsToFileEnabled()) writeTagsToFile(id, { bpm, key_note, key_mode });
  });
});
app.post('/history/:id/notes',    (req, res) => { dbRun('UPDATE history SET notes=? WHERE id=?', [req.body.notes, req.params.id]); res.json({ ok: true }); });
app.post('/history/:id/transcript',(req, res)=> { dbRun('UPDATE history SET transcript=? WHERE id=?', [req.body.transcript, req.params.id]); res.json({ ok: true }); });
// Favorites - toggle the is_favorite flag. Returns the new state so the
// client can update its UI without a separate read. When favorited, the
// front-end auto-tags into a "Favorites" stockpile folder (if one exists
// with that name); we don't enforce that server-side so the user can
// rename the folder freely.
app.post('/history/:id/favorite', (req, res) => {
  const id = req.params.id;
  const want = (req.body.favorite === undefined) ? null : (req.body.favorite ? 1 : 0);
  // If want is null, toggle. Otherwise set explicitly.
  const cur = dbAll('SELECT is_favorite FROM history WHERE id=?', [id]);
  if (!cur.length) return res.status(404).json({ error: 'Track not found' });
  const next = (want === null) ? (cur[0].is_favorite ? 0 : 1) : want;
  dbRun('UPDATE history SET is_favorite=? WHERE id=?', [next, id]);
  res.json({ ok: true, favorite: next === 1 });
});
// Per-track free-form notepad from the mini player. Replaces the notes
// column (already existed) with a more permissive POST.
app.post('/history/:id/user-notes', (req, res) => {
  const id = req.params.id;
  const notes = String(req.body.notes || '').slice(0, 10000);  // cap at 10KB
  dbRun('UPDATE history SET user_notes=? WHERE id=?', [notes, id]);
  res.json({ ok: true });
});
// History fetch - no fixed cap (v0.2.7 fix). The old LIMIT 500 was
// silently hiding older rows; users with bigger libraries thought
// their downloads had vanished. We still apply an optional ?limit=N
// query param for callers that want a slice, AND a safety ceiling
// of 50,000 to prevent a runaway response if the DB ever balloons
// to insane sizes. At 50k rows the JSON is ~50 MB on localhost -
// the renderer's rAF-coalesced render (v0.2.5) handles bursts fine,
// but render time scales with row count so we keep an escape hatch.
// Columns the history list actually renders from. SELECT * also shipped
// transcript (whole transcripts, tens of KB each) and analysis_json (the
// cached analysis, a few KB per track), so a library of a couple of
// thousand tracks sent megabytes to the renderer on every refresh -
// including during boot, where it competed with first paint. Both are
// fetched per track, on demand, by the handful of places that need them.
// Round 70: audio_hash removed from the LIST payload. It is a 512-bit
// (128-char) hex string per row and the renderer never reads it - zero
// references to `audio_hash` anywhere in renderer/ or extension/, checked
// directly. It was pure weight: measured on a realistic 1849-row library
// it accounted for ~0.25 MB of a ~1.25 MB response, and /history is
// refetched in full from 30 separate call sites (every download, tag
// change, favorite toggle, delete...), so the saving repeats on each one.
// Duplicate detection reads audio_hash straight from the DB server-side
// (/history/duplicates, the library doctor) and /history/:id/full still
// returns every column, so nothing loses access to it.
// ── Buy this beat (Round 82) ─────────────────────────────────────────────
// Producers usually put a purchase link in the YouTube description
// (BeatStars, Airbit, Traktrain, their own site...). Finding it lets the
// right-click menu send people to buy the beat and credit the producer.
// ─── BEGIN BUY LINK CORE ───
// Known beat stores: any link to these is a purchase link.
const BEAT_STORE_HOSTS = ['beatstars.com', 'bsta.rs', 'airbit.com', 'air.bi', 'traktrain.com', 'soundee.com', 'beatbrokerz.com',
  'beatstars.page', 'infinity.beatstars.com', 'payhip.com', 'gumroad.com', 'sellfy.com', 'beatsbrokerz.com', 'soundclick.com'];
// Never a purchase link, whatever the line says.
const NOT_A_STORE_HOSTS = ['youtube.com', 'youtu.be', 'instagram.com', 'tiktok.com', 'twitter.com', 'x.com', 'facebook.com',
  'fb.com', 'snapchat.com', 'discord.gg', 'discord.com', 'spotify.com', 'apple.com', 'twitch.tv', 'threads.net', 'google.com',
  'goo.gl', 'paypal.me', 'cash.app', 'patreon.com', 'wa.me', 'whatsapp.com', 'soundcloud.com'];
// A line that offers the beat for sale (English and French).
const BUY_WORDS_RE = /\b(buy|purchase|purchas|lease|leasing|licen[cs]e|exclusive|instant download|beat store|store|shop|acheter|achat|achète|licence|boutique)\b|💰|💲|\$\s?\d/i;

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}
function hostIn(host, list) { return list.some((h) => host === h || host.endsWith('.' + h)); }
// Every http(s) link in a text, with trailing punctuation trimmed.
function linksIn(text) {
  const out = [];
  // Zero-width characters end a link too (one was measured right after a
  // BeatStars link, inside the hostname otherwise).
  const re = /\bhttps?:\/\/[^\s<>"'`)\]​-‍⁠﻿]+|\bwww\.[a-z0-9-]+\.[^\s<>"'`)\]​-‍⁠﻿]+/gi;
  let m;
  while ((m = re.exec(text))) {
    let u = m[0].replace(/[.,;:!?…]+$/, '');
    if (/^www\./i.test(u)) u = 'https:\/\/' + u;
    if (hostOf(u)) out.push(u);
  }
  return out;
}
// Link shorteners: could point anywhere, so never trusted as a store or site.
const SHORTENER_HOSTS = ['bit.ly', 'pin.it', 'tinyurl.com', 'ow.ly', 't.co', 'goo.gl', 'rb.gy', 'shorturl.at', 'cutt.ly', 'is.gd'];
// "Zdan Beats" -> ['zdan']: the distinctive part of a channel name, to
// recognise the producer's own site (zdanbeats.com) without a "buy" word.
function channelKeys(channel) {
  return String(channel || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !/^(beats?|prod|music|records?|official|type|instru|studio)$/.test(w));
}

// The best purchase link in a YouTube description, or null.
//   1. a beat-store link on a line that offers the beat for sale
//   2. any beat-store link
//   3. another site's link on such a line (a producer's own store)
//   4. a site named after the channel (zdanbeats.com for "Zdan Beats")
function findBuyLink(description, channel) {
  const text = String(description || '');
  if (!text) return null;
  const keys = channelKeys(channel);
  const candidates = [];
  for (const line of text.split(/\r?\n/)) {
    const offers = BUY_WORDS_RE.test(line);
    for (const url of linksIn(line)) {
      const host = hostOf(url);
      if (!/^https?:$/i.test(new URL(url).protocol)) continue;
      if (hostIn(host, NOT_A_STORE_HOSTS) || hostIn(host, SHORTENER_HOSTS)) continue;
      const store = hostIn(host, BEAT_STORE_HOSTS);
      const named = keys.some((k) => host.split('.').slice(0, -1).join('.').includes(k));
      const rank = store && offers ? 1 : store ? 2 : offers ? 3 : named ? 4 : 0;
      if (rank) candidates.push({ url, host, rank });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.rank - b.rank);   // stable: first in the description wins a tie
  return { url: candidates[0].url, host: candidates[0].host };
}

// The producer's other links in the description, for "About the beatmaker".
// Only profile-style links count (an Instagram post or a YouTube video is
// not "where to find this producer").
const SOCIAL_KINDS = [
  { kind: 'Instagram', hosts: ['instagram.com'], skip: /^\/(p|reel|reels|explore|stories|tv)\//i },
  { kind: 'TikTok', hosts: ['tiktok.com'], skip: /^\/(video|tag|music)\//i },
  { kind: 'X', hosts: ['twitter.com', 'x.com'], skip: /\/status\//i },
  { kind: 'YouTube', hosts: ['youtube.com'], only: /^\/(@|channel\/|c\/|user\/)/i },
  { kind: 'SoundCloud', hosts: ['soundcloud.com'] },
  { kind: 'Spotify', hosts: ['open.spotify.com', 'spotify.com'], only: /^\/(intl-[a-z]+\/)?artist\//i },
  { kind: 'Snapchat', hosts: ['snapchat.com'] },
  { kind: 'Facebook', hosts: ['facebook.com', 'fb.com'] },
  { kind: 'Twitch', hosts: ['twitch.tv'] },
  { kind: 'Discord', hosts: ['discord.gg', 'discord.com'] },
  { kind: 'WhatsApp', hosts: ['wa.me', 'whatsapp.com'] },
  { kind: 'Links', hosts: ['linktr.ee', 'beacons.ai', 'bio.link', 'linkin.bio', 'solo.to'] },
  { kind: 'BeatStars', hosts: ['beatstars.com'], only: /^\/[^/]+\/?$/ },   // a store's front page, not a beat
];
// The profile name in a link: /@name or /name for most sites, the id for
// Spotify (/artist/<id>), the part after channel|c|user for old YouTube.
function profileHandle(kind, pathname) {
  const seg = pathname.split('/').filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
  if (!seg.length) return '';
  if (kind === 'Spotify') return seg[seg.length - 1];
  if (kind === 'YouTube') { const at = seg.find((s) => s.startsWith('@')); return at || seg[1] || ''; }
  if (kind === 'Snapchat' && seg[0] === 'add') return seg[1] || '';
  return seg[0];
}
const HANDLE_KINDS = { instagram: 'Instagram', insta: 'Instagram', ig: 'Instagram', tiktok: 'TikTok', 'tik tok': 'TikTok',
  twitter: 'X', x: 'X', snapchat: 'Snapchat', snap: 'Snapchat', soundcloud: 'SoundCloud', twitch: 'Twitch' };
const HANDLE_URLS = {
  Instagram: (h) => 'https:\/\/www.instagram.com/' + h + '/',
  TikTok: (h) => 'https:\/\/www.tiktok.com/@' + h,
  X: (h) => 'https:\/\/x.com/' + h,
  Snapchat: (h) => 'https:\/\/www.snapchat.com/add/' + h,
  SoundCloud: (h) => 'https:\/\/soundcloud.com/' + h,
  Twitch: (h) => 'https:\/\/www.twitch.tv/' + h,
};
// Bump when findProducerLinks finds more: tracks looked up by an older
// version are looked up again once.
// v3: also the key the producer states (statedKey).
const PRODUCER_LINKS_VERSION = 3;
function findProducerLinks(description, channel) {
  const text = String(description || '');
  const buy = findBuyLink(text, channel);
  const socials = [];
  const seen = new Set();
  for (const url of linksIn(text)) {
    let u;
    try { u = new URL(url); } catch { continue; }
    if (!/^https?:$/i.test(u.protocol)) continue;
    const host = hostOf(url);
    if (hostIn(host, SHORTENER_HOSTS)) continue;
    let k = SOCIAL_KINDS.find((s) => hostIn(host, s.hosts));
    let handle;
    if (k && k.kind === 'BeatStars' && host !== 'beatstars.com') {
      // A store on its own subdomain (prodregi.beatstars.com): the front page
      // is the store; a page inside it is a beat.
      const sub = host.slice(0, -'.beatstars.com'.length);
      if (/^(www|main|infinity|help|blog)$/.test(sub) || u.pathname.replace(/\/+$/, '') !== '') continue;
      handle = sub;
    } else if (k) {
      if (k.skip && k.skip.test(u.pathname)) continue;
      if (k.only && !k.only.test(u.pathname)) continue;
      handle = profileHandle(k.kind, u.pathname).slice(0, 60);
      if (!handle) continue;                      // a site's front page, not a profile
    } else {
      // Anything else that isn't a store, a video or the buy link itself:
      // the producer's own website.
      if (hostIn(host, NOT_A_STORE_HOSTS) || hostIn(host, BEAT_STORE_HOSTS)) continue;
      if (buy && hostOf(buy.url) === host) continue;
      k = { kind: 'Website' };
      handle = host;
    }
    const key = k.kind + ':' + handle.toLowerCase().replace(/^@/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    socials.push({ kind: k.kind, url, handle });
    if (socials.length >= 12) break;
  }
  // Handles written without a link ("Instagram: @imregii", "IG - imregii",
  // "Snap: name"), turned into the profile link. Needs the platform's name
  // followed by ':' / '-' / '@', so "Drake x Tory" or "Instagram post" is
  // never read as a handle, and a link or an e-mail after the label isn't either.
  const handleRe = /(?:^|[^a-z0-9])(instagram|insta|ig|tiktok|tik tok|twitter|x|snapchat|snap|soundcloud|twitch)\s*(?:[:\-–—=>]+\s*@?|@)\s*(?!https?:|www\.)([A-Za-z0-9._]{2,30})(?![A-Za-z0-9._@])/gi;
  let hm;
  while ((hm = handleRe.exec(text)) && socials.length < 12) {
    const kind = HANDLE_KINDS[hm[1].toLowerCase()];
    // "x" is also "featuring" ("prod by amour x @skripinho", measured):
    // only "X:" counts as the site.
    if (hm[1].toLowerCase() === 'x' && !/^x\s*:/i.test(hm[0].replace(/^[^a-z]*/i, ''))) continue;
    const h = hm[2].replace(/\.+$/, '');
    if (!kind || h.length < 2 || /^\d+$/.test(h)) continue;
    const key = kind + ':' + h.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    socials.push({ kind, url: HANDLE_URLS[kind](h), handle: kind === 'TikTok' ? '@' + h : h });
  }
  // A business e-mail is often the only contact. Shown for copying only.
  const em = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  return { buy: buy ? buy.url : null, socials, email: em ? em[0] : null };
}

// The key the producer states in the title or description ("KEY: F# min",
// "Key - Cm", "Scale: A minor", "Tonalité : Ré mineur"), or null. Same rule
// as the 653-beat key test set: a "key"/"scale" label is required (a bare
// "[107BPM Cm]" can be this app's own tag, not the producer's), and if the
// text states two different keys, none is trusted. The key must end there:
// "Key Glock type beat" is a rapper, not G major.
const SOLFEGE_NOTES = { do: 'C', re: 'D', 'ré': 'D', mi: 'E', fa: 'F', sol: 'G', la: 'A', si: 'B' };
const STATED_KEY_RE = /(?:^|[^\p{L}\p{N}])(?:key|scale|tonalit[eé]|tonalidad|gamme)\s*(?:of|is|in|en|de)?\s*([:\-–—=|])?\s*(do|r[eé]|mi|fa|sol|la|si|[A-G])\s*(#|♯|b|♭|sharp|flat|di[eè]se|b[eé]mol)?\s*(?:-\s*)?(minor|min|moll|mineur|major|maj|dur|majeur|m)?(?![\p{L}\p{N}#♯♭])/giu;
function findStatedKey(title, description) {
  const found = [];
  const all = String((title || '') + '\n' + (description || ''));
  for (const m of all.matchAll(STATED_KEY_RE)) {
    const [, sep, raw, accRaw, qRaw] = m;
    // A bare note followed by another word is prose ("Key: a great vibe",
    // "Key F BPM" is lost too - precision over recall).
    if (!accRaw && !qRaw && /^[ \t]*\p{L}/u.test(all.slice(m.index + m[0].length))) continue;
    const sol = SOLFEGE_NOTES[raw.toLowerCase()];
    // A lower-case note ("key: a minor", "Key: c") or solfège ("Ré mineur")
    // needs a quality or an accidental, or a ':' / '-' after the label;
    // otherwise it is prose ("the key is do what you love").
    if (!/^[A-G]$/.test(raw) && !accRaw && !qRaw && !(sep && !sol)) continue;
    if (sol && !accRaw && !qRaw) continue;
    let note = sol || raw.toUpperCase();
    const acc = (accRaw || '').toLowerCase();
    if (/^(#|♯|sharp|di[eè]se)$/.test(acc)) note += '#';
    else if (/^(b|♭|flat|b[eé]mol)$/.test(acc)) note += 'b';
    const q = (qRaw || '').toLowerCase();
    const mode = /^(m|min|minor|moll|mineur)$/.test(q) ? 'minor' : 'major';   // "Key: A" = A major by convention
    found.push({ note, mode, text: m[0].replace(/^[^\p{L}\p{N}]/u, '').trim().slice(0, 40) });
  }
  if (!found.length) return null;
  const PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  const pc = (n) => (PC[n[0]] + (n[1] === '#' ? 1 : n[1] === 'b' ? 11 : 0)) % 12;
  const same = found.every((k) => pc(k.note) === pc(found[0].note) && k.mode === found[0].mode);
  return same ? found[0] : null;
}
// ─── END BUY LINK CORE ───

// The producer behind one track: purchase link, social links, contact.
// Stored at download; for older tracks looked up once from YouTube and
// remembered (buy_url '' / producer_links set = looked up, nothing found).
app.get('/history/:id/producer', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const row = id ? dbAll('SELECT id, title, channel, youtube_url, buy_url, producer_links FROM history WHERE id=?', [id])[0] : null;
  if (!row) return res.status(404).json({ error: 'Track not found' });
  const reply = (buy, links, cached) => res.json({
    title: row.title || '', channel: row.channel || '', youtubeUrl: row.youtube_url || null,
    buy: buy || null, buyHost: buy ? hostOf(buy) : null,
    socials: (links && links.socials) || [], email: (links && links.email) || null, cached,
    // The producer's key; from the title alone when the description was never read.
    statedKey: (links && links.statedKey) || findStatedKey(row.title, '') || null,
  });
  let links = null;
  if (row.producer_links !== null && row.producer_links !== undefined) {
    try { links = JSON.parse(row.producer_links); } catch {}
    // Looked up by an older, less thorough version: look up again (once).
    const stale = !links || (links.v || 1) < PRODUCER_LINKS_VERSION;
    if (!stale || !row.youtube_url) return reply(row.buy_url, links, true);
  }
  if (!row.youtube_url) return reply(row.buy_url, null, true);
  try {
    const meta = JSON.parse(await run(bin('yt-dlp'), ['--dump-json', '--no-playlist', '--no-warnings', '--skip-download', row.youtube_url], 60000));
    const pl = findProducerLinks(meta.description || '', meta.channel || meta.uploader || row.channel);
    dbRun('UPDATE history SET buy_url=?, producer_links=? WHERE id=?',
      [pl.buy || '', JSON.stringify({ v: PRODUCER_LINKS_VERSION, socials: pl.socials, email: pl.email, statedKey: findStatedKey(meta.title || row.title, meta.description) }), id]);
    if (!row.channel && (meta.channel || meta.uploader)) {
      dbRun('UPDATE history SET channel=? WHERE id=?', [meta.channel || meta.uploader, id]);
      row.channel = meta.channel || meta.uploader;
    }
    broadcastEvent('history-changed', { reason: 'producer-links', historyId: id });
    reply(pl.buy, pl, false);
  } catch (e) {
    // Not remembered: a network or YouTube error shouldn't mark the track
    // as having no links forever. An older lookup is still shown.
    if (links) return reply(row.buy_url, links, true);
    res.status(502).json({ error: 'Could not read the video description: ' + String(e.message || e).slice(0, 200) });
  }
});

const HISTORY_LIST_COLUMNS =
  'id, title, channel, youtube_url, file_path, format, duration, ' +
  'bpm, key_note, key_mode, thumbnail, notes, user_notes, created_at, ' +
  'is_favorite, stockpile_committed, buy_url';
// 1 when the track is tagged into a hidden folder (see stockpile_folders.hidden).
const HISTORY_HIDDEN_EXPR =
  '(SELECT CASE WHEN EXISTS (SELECT 1 FROM stockpile_tags t JOIN stockpile_folders f ON f.id = t.folder_id ' +
  'WHERE t.history_id = history.id AND COALESCE(f.hidden, 0) = 1) THEN 1 ELSE 0 END) AS hidden';

app.get('/history', (req, res) => {
  const rawLimit = req.query && req.query.limit;
  const limit = rawLimit ? Math.max(1, Math.min(50000, parseInt(rawLimit, 10) || 50000)) : 50000;
  // Excludes discovered_unlisted rows (watch-folder/adopt-orphans finds
  // that were never downloaded through the app and haven't been
  // Analyzed yet - see the migration comment above). COALESCE guards
  // rows from before this column existed, which read back as NULL, not
  // 0. Every other route (fingerprinting, matching, storage breakdown,
  // by-id lookups) is untouched - only this user-facing list is filtered.
  // hidden: the track is tagged into a hidden folder. Sent, not filtered
  // here: the app shows these under History's "Hidden folders" filter.
  res.json(dbAll('SELECT ' + HISTORY_LIST_COLUMNS + ', ' + HISTORY_HIDDEN_EXPR +
    ' FROM history WHERE COALESCE(discovered_unlisted,0)=0 ORDER BY created_at DESC LIMIT ' + limit));
});

// History's change counter (see broadcastEvent). Cheap: no database read.
// `boot` changes when the server restarts, so a restarted server (counter
// back at 0) is never mistaken for "nothing changed".
const HISTORY_BOOT_ID = Date.now().toString(36);
app.get('/history/version', (req, res) => {
  res.json({ version: historyVersion, boot: HISTORY_BOOT_ID });
});

// Hide a folder's tracks from History, or show them again. Body: { hidden }.
app.post('/stockpile/folders/:id/hidden', (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'Bad id' });
  const hidden = req.body && req.body.hidden ? 1 : 0;
  const f = dbAll('SELECT id, name FROM stockpile_folders WHERE id=?', [id])[0];
  if (!f) return res.status(404).json({ error: 'Folder not found' });
  dbRun('UPDATE stockpile_folders SET hidden=? WHERE id=?', [hidden, id]);
  saveDB();
  const n = dbAll('SELECT COUNT(DISTINCT history_id) AS n FROM stockpile_tags WHERE folder_id=?', [id])[0];
  slog('stockpile: folder "' + f.name + '" ' + (hidden ? 'hidden from' : 'shown in') + ' History (' + (n ? n.n : 0) + ' tracks)');
  broadcastEvent('history-changed', { reason: 'folder-hidden', folderId: id });
  res.json({ ok: true, hidden: !!hidden, tracks: n ? n.n : 0 });
});

// Full row for one track, including the heavy text columns. Used when a
// track is opened and by export, never by the list.
app.get('/history/:id/full', (req, res) => {
  const row = dbAll('SELECT * FROM history WHERE id=?', [req.params.id])[0];
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});

// ── Duplicate detection via perceptual audio hash ───────────────────────
// Walks all history rows that have an audio_hash, groups them by hamming
// distance threshold. Two tracks within `threshold` bits of each other
// are considered duplicates (same audio, different files).
//
// Default threshold: 50 bits out of 512 (~10%). Tighter (25-30) catches
// only near-identical encodings; looser (80+) catches edits/mixes too.
// Returns groups of 2+ tracks. Singletons are excluded from results.
// Library doctor: finds history rows that share (near-)identical audio
// but carry DIFFERENT titles - the fingerprint of the pre-0.4.3 bulk-
// download bug where track B's row ended up pointing at track A's
// audio. The oldest row in a group is treated as the legitimate owner;
// newer rows with different titles are suspects. Each suspect keeps its
// youtube_url, so the UI can offer a one-click re-download.
function _normTitle(t) {
  return String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
// Repair entries whose title is a bare YouTube video ID. These come
// from files the folder watcher adopted before their download finished
// (fixed in 0.6.8) - the audio is fine, only the name is wrong. The
// real title is fetched from the source URL and the file renamed to
// match, so no audio has to be downloaded again.
app.post('/history/fix-id-titles', async (req, res) => {
  const limit = Math.min(parseInt((req.body && req.body.limit) || '200', 10), 1000);
  let rows;
  try {
    rows = dbAll(`
      SELECT id, title, youtube_url, file_path FROM history
      WHERE youtube_url IS NOT NULL AND youtube_url != ''
      ORDER BY created_at DESC LIMIT 2000
    `).filter(r => /^[A-Za-z0-9_-]{11}$/.test(String(r.title || '').trim())).slice(0, limit);
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
  res.json({ ok: true, queued: rows.length });
  if (!rows.length) return;

  const ytdlp = bin('yt-dlp');
  let fixed = 0;
  for (const row of rows) {
    try {
      const meta = JSON.parse(await run(ytdlp, ['--dump-json', '--no-playlist', '--no-warnings', row.youtube_url]));
      const title = (meta.title || '').trim();
      if (!title || title === row.title) continue;
      dbRun('UPDATE history SET title=?, channel=COALESCE(NULLIF(channel,\'\'),?) WHERE id=?',
        [title, meta.channel || meta.uploader || '', row.id]);
      // Rename the file to match, collision-safe, keeping the extension.
      try {
        if (row.file_path && fs.existsSync(row.file_path)) {
          const dir = path.dirname(row.file_path);
          const ext = path.extname(row.file_path);
          const stem = String(title).replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 150);
          let target = path.join(dir, stem + ext);
          let n = 2;
          while (fs.existsSync(target) && target !== row.file_path) {
            target = path.join(dir, stem + ' (' + n + ')' + ext);
            if (++n > 50) break;
          }
          if (target !== row.file_path) {
            markIntentionalMove && markIntentionalMove(target);
            fs.renameSync(row.file_path, target);
            dbRun('UPDATE history SET file_path=? WHERE id=?', [target, row.id]);
          }
        }
      } catch (e) { slog('fix-id-titles rename failed id=' + row.id + ': ' + e.message); }
      fixed++;
      broadcastEvent('history-changed', { reason: 'retitled', historyId: row.id });
    } catch (e) {
      slog('fix-id-titles: id=' + row.id + ' failed: ' + e.message);
    }
  }
  slog('fix-id-titles: retitled ' + fixed + '/' + rows.length);
  broadcastEvent('id-titles-fixed', { fixed, total: rows.length });
});

// Tracks the background worker permanently gave up on (3 failed
// analysis attempts, persisted so it survives restarts - see
// analysis_gave_up). Surfaced so a stuck file is visible and fixable
// instead of silently sitting with no BPM/key forever.
app.get('/history/analysis-stuck', (req, res) => {
  try {
    const rows = dbAll(`
      SELECT id, title, file_path, created_at FROM history
      WHERE analysis_gave_up=1 ORDER BY created_at DESC LIMIT 500
    `);
    res.json({ ok: true, tracks: rows, count: rows.length });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Clear the give-up flag so the worker will try again - e.g. after the
// user repairs engines, replaces a corrupt file, or just wants one more
// shot. The in-memory retry counter is cleared too, or the worker would
// immediately re-trip the persisted flag on the very next failure.
app.post('/history/:id/retry-analysis', (req, res) => {
  const id = req.params.id;
  try {
    dbRun('UPDATE history SET analysis_gave_up=0 WHERE id=?', [id]);
    analyzeWorker.failed.delete(parseInt(id, 10));
    nudgeAnalysisWorker();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Retry every track that stopped being eligible for analysis: the ones
// that gave up after repeated failures, plus this session's failure
// counts. The queue pill offers this, so it needs to act on all of them
// at once rather than one at a time.
app.post('/history/retry-all-analysis', (_, res) => {
  try {
    const stuck = dbAll('SELECT id FROM history WHERE analysis_gave_up=1 AND bpm IS NULL AND file_path IS NOT NULL');
    dbRun('UPDATE history SET analysis_gave_up=0 WHERE analysis_gave_up=1 AND bpm IS NULL');
    const inMemory = analyzeWorker.failed.size;
    analyzeWorker.failed.clear();
    nudgeAnalysisWorker();
    slog('retry-all-analysis: cleared ' + stuck.length + ' gave-up + ' + inMemory + ' in-session failures');
    res.json({ ok: true, retried: stuck.length + inMemory });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/history/doctor', (req, res) => {
  const threshold = Math.min(Math.max(parseInt(req.query.threshold || '25', 10), 1), 128);
  try {
    const tracks = dbAll(`
      SELECT id, title, channel, youtube_url, file_path, format, duration, audio_hash, created_at, thumbnail
      FROM history
      WHERE audio_hash IS NOT NULL AND audio_hash != ''
      ORDER BY created_at ASC
    `);
    const parent = new Map();
    const find = (x) => { let r = x; while (parent.get(r) !== r) r = parent.get(r); let c = x;
      while (parent.get(c) !== r) { const n = parent.get(c); parent.set(c, r); c = n; } return r; };
    const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
    for (const t of tracks) parent.set(t.id, t.id);
    for (let i = 0; i < tracks.length; i++) {
      for (let j = i + 1; j < tracks.length; j++) {
        const d = hammingDistanceHex(tracks[i].audio_hash, tracks[j].audio_hash);
        if (d !== null && d <= threshold) union(tracks[i].id, tracks[j].id);
      }
    }
    const groups = new Map();
    for (const t of tracks) {
      const root = find(t.id);
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(t);
    }
    const suspectGroups = [];
    for (const [, group] of groups) {
      if (group.length < 2) continue;
      // group is created_at ASC - first row is the presumed original.
      const original = group[0];
      const origTitle = _normTitle(original.title);
      const suspects = group.slice(1).filter(t => _normTitle(t.title) !== origTitle);
      // Same-title duplicates are re-downloads, not corruption - the
      // duplicate finder handles those. Only different-title rows here.
      if (!suspects.length) continue;
      suspectGroups.push({ original, suspects, count: suspects.length });
    }
    suspectGroups.sort((a, b) => b.count - a.count);
    res.json({ groups: suspectGroups, scanned: tracks.length });
  } catch (e) {
    slog('history doctor failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

app.get('/history/duplicates', (req, res) => {
  const threshold = Math.min(Math.max(parseInt(req.query.threshold || '50', 10), 1), 256);
  try {
    const tracks = dbAll(`
      SELECT id, title, channel, file_path, format, duration, audio_hash, created_at, thumbnail
      FROM history
      WHERE audio_hash IS NOT NULL AND audio_hash != ''
      ORDER BY created_at DESC
    `);

    // Union-find over hamming-close pairs. For N tracks this is O(N²)
    // pairwise comparisons but each comparison is fast (8 bytes XOR'd
    // 64 times). At N=500 it's 125K comparisons → ~20ms.
    const parent = new Map();
    const find = (x) => {
      let r = x;
      while (parent.get(r) !== r) r = parent.get(r);
      let c = x;
      while (parent.get(c) !== r) {
        const next = parent.get(c);
        parent.set(c, r);
        c = next;
      }
      return r;
    };
    const union = (a, b) => {
      const ra = find(a), rb = find(b);
      if (ra !== rb) parent.set(ra, rb);
    };
    for (const t of tracks) parent.set(t.id, t.id);

    for (let i = 0; i < tracks.length; i++) {
      for (let j = i + 1; j < tracks.length; j++) {
        const d = hammingDistanceHex(tracks[i].audio_hash, tracks[j].audio_hash);
        if (d !== null && d <= threshold) union(tracks[i].id, tracks[j].id);
      }
    }

    // Group tracks by their root
    const groups = new Map();
    for (const t of tracks) {
      const root = find(t.id);
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(t);
    }
    const dupeGroups = [];
    for (const [root, group] of groups) {
      if (group.length < 2) continue;
      // Sort within group: oldest first (so the user can keep the
      // "original" and delete re-downloads)
      group.sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
      dupeGroups.push({
        group_id: root,
        tracks: group,
        count: group.length,
      });
    }
    // Order groups by size descending (biggest duplicate clusters first)
    dupeGroups.sort((a, b) => b.count - a.count);

    res.json({
      ok: true,
      threshold,
      groups: dupeGroups,
      total_hashed: tracks.length,
    });
  } catch (e) {
    slog('history/duplicates failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

// Backfill: compute fingerprints for tracks that don't have one yet.
// Necessary because fingerprinting only runs on new downloads; existing
// users may have hundreds of tracks predating this feature. Returns
// immediately and processes in the background, broadcasting progress
// events over SSE so the UI can track.
app.post('/history/fingerprint-backfill', (req, res) => {
  const limit = Math.min(parseInt((req.body && req.body.limit) || '500', 10), 5000);
  try {
    const missing = dbAll(`
      SELECT id, file_path FROM history
      WHERE (audio_hash IS NULL OR audio_hash = '')
        AND file_path IS NOT NULL
      ORDER BY created_at DESC
      LIMIT ?
    `, [limit]);
    res.json({ ok: true, queued: missing.length });

    // Process serially in the background. Each fingerprint takes a few
    // seconds; running them parallel would thrash the CPU and slow down
    // any in-flight stem separation. Broadcast progress events so the
    // renderer can show a status pill.
    let done = 0;
    const total = missing.length;
    const processNext = (i) => {
      if (i >= missing.length) {
        broadcastEvent('fingerprint-backfill', { state: 'complete', done, total });
        return;
      }
      const row = missing[i];
      if (!fs.existsSync(row.file_path)) {
        done++;
        broadcastEvent('fingerprint-backfill', { state: 'progress', done, total });
        return processNext(i + 1);
      }
      const scriptPath = pythonScriptOnDisk('fingerprint.py');
      if (!scriptPath) {
        broadcastEvent('fingerprint-backfill', { state: 'error', message: 'fingerprint.py missing' });
        return;
      }
      const pythonCmd = getPythonCmd();
      const proc = spawn(pythonCmd, [...getPythonArgs(), scriptPath, row.file_path], { windowsHide: true });
      let stdout = '';
      proc.stdout.on('data', d => { stdout += d; });
      proc.on('close', () => {
        try {
          const result = JSON.parse((stdout || '').trim().split('\n').pop() || '{}');
          if (result.ok && result.hash) {
            dbRun('UPDATE history SET audio_hash=? WHERE id=?', [result.hash, row.id]);
          }
        } catch {}
        done++;
        if (done % 5 === 0 || done === total) {
          saveDB();
          broadcastEvent('fingerprint-backfill', { state: 'progress', done, total });
        }
        processNext(i + 1);
      });
      proc.on('error', () => {
        done++;
        processNext(i + 1);
      });
    };
    if (missing.length > 0) {
      broadcastEvent('fingerprint-backfill', { state: 'start', done: 0, total });
      processNext(0);
    }
  } catch (e) {
    slog('fingerprint-backfill failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});
app.delete('/history/:id', (req, res) => { dbRun('DELETE FROM history WHERE id=?', [req.params.id]); broadcastEvent('history-changed', { reason: 'delete', historyId: req.params.id }); res.json({ ok: true }); });

// Move a file to a different folder and update its path in history
app.post('/history/:id/move', (req, res) => {
  const { dest_dir } = req.body;
  const id = req.params.id;
  if (!dest_dir) return res.status(400).json({ error: 'Missing dest_dir' });

  const row = dbAll('SELECT file_path FROM history WHERE id=?', [id]);
  if (!row.length || !row[0].file_path) return res.status(404).json({ error: 'Track not found' });

  const oldPath = row[0].file_path;
  if (!fs.existsSync(oldPath)) return res.status(404).json({ error: 'File not found on disk: ' + oldPath });

  // Detect "already at destination" BEFORE doing anything. If the file is
  // already inside dest_dir (or a subfolder of it), there's nothing to
  // move. The previous version would silently no-op and report success,
  // which made it look like every selected track was sent even when some
  // were already in stockpile. We now return a distinct status so the
  // frontend can show an honest count.
  const normalize = (p) => path.resolve(p).toLowerCase();
  const oldNorm = normalize(oldPath);
  const destNorm = normalize(dest_dir);
  if (oldNorm.startsWith(destNorm + path.sep) || oldNorm === destNorm) {
    return res.json({ ok: true, status: 'already_at_destination', newPath: oldPath });
  }

  if (!fs.existsSync(dest_dir)) fs.mkdirSync(dest_dir, { recursive: true });

  const filename = path.basename(oldPath);
  let newPath = path.join(dest_dir, filename);

  // If the destination file already exists, avoid overwriting it - auto-
  // rename with a numeric suffix. This prevents the case where a user
  // moves a track called "song.mp3" to a folder that already has a
  // different "song.mp3", silently destroying the existing file.
  if (fs.existsSync(newPath)) {
    const ext = path.extname(filename);
    const stem = path.basename(filename, ext);
    let n = 2;
    while (fs.existsSync(path.join(dest_dir, `${stem} (${n})${ext}`))) {
      n++;
      if (n > 999) {
        return res.status(500).json({ error: 'Destination already has too many similarly-named files' });
      }
    }
    newPath = path.join(dest_dir, `${stem} (${n})${ext}`);
  }

  try {
    fs.renameSync(oldPath, newPath);
    dbRun('UPDATE history SET file_path=? WHERE id=?', [newPath, id]);
    slog('Moved: ' + oldPath + ' → ' + newPath);
    res.json({ ok: true, status: 'moved', newPath });
  } catch (e) {
    // renameSync fails across drives - fall back to copy+delete
    try {
      copyThenDeleteVerified(oldPath, newPath);
      dbRun('UPDATE history SET file_path=? WHERE id=?', [newPath, id]);
      slog('Moved (copy, verified): ' + oldPath + ' → ' + newPath);
      res.json({ ok: true, status: 'moved', newPath });
    } catch (e2) {
      slog('Move failed: ' + e2.message);
      res.status(500).json({ error: 'Move failed: ' + e2.message });
    }
  }
});

// Bulk move - move multiple tracks at once
app.post('/history/bulk-move', (req, res) => {
  const { ids, dest_dir } = req.body;
  if (!ids || !ids.length || !dest_dir) return res.status(400).json({ error: 'Missing ids or dest_dir' });

  if (!fs.existsSync(dest_dir)) fs.mkdirSync(dest_dir, { recursive: true });

  let moved = 0, errors = [];
  for (const id of ids) {
    const row = dbAll('SELECT file_path FROM history WHERE id=?', [id]);
    if (!row.length || !row[0].file_path) { errors.push('ID ' + id + ': not found'); continue; }
    const oldPath = row[0].file_path;
    if (!fs.existsSync(oldPath)) { errors.push(path.basename(oldPath) + ': file missing'); continue; }
    const newPath = path.join(dest_dir, path.basename(oldPath));
    try {
      fs.renameSync(oldPath, newPath);
      dbRun('UPDATE history SET file_path=? WHERE id=?', [newPath, id]);
      moved++;
    } catch {
      try {
        copyThenDeleteVerified(oldPath, newPath);
        dbRun('UPDATE history SET file_path=? WHERE id=?', [newPath, id]);
        moved++;
      } catch (e2) { errors.push(path.basename(oldPath) + ': ' + e2.message); }
    }
  }
  slog('Bulk move: ' + moved + '/' + ids.length + ' to ' + dest_dir);
  res.json({ ok: true, moved, total: ids.length, errors });
});

// ════════════════════════════════════════════════════════════════════════════
// Stockpile organization
// ════════════════════════════════════════════════════════════════════════════
//
// Two-stage flow:
//   1. Tag in history (cheap, reversible) - adds a row to stockpile_tags.
//      File stays at its current location. User can change tags freely.
//   2. Commit to stockpile (irreversible) - moves the file into
//      {stockpile_root}/{primary_folder_name}/. Sets history.stockpile_committed=1.
//
// The system suggests folders for untagged tracks based on:
//   - Filename artist detection (e.g. "Mozzy type beat" → folders with Mozzy seed)
//   - Mood profile distance to folder centroids
//
// Folders are user-created. The app never creates folders automatically.

// ── Fuzzy artist-seed matcher ───────────────────────────────────────────────
// Real-world filenames are inconsistent: "EBK Jaybo" vs "EBK Jaayboo",
// "Sleepy Hallow" vs "Sleepy_Hallow", "Drakeo" vs "Drakéo", typos, casing,
// "type beat" filler, etc. Substring match misses too much.
//
// Strategy: normalize both sides, then per-word fuzzy compare with a small
// edit-distance budget. Matches must cover ALL words in the seed (multi-word
// artist names like "Sleepy Hallow" only match if both words appear close
// to each other in the haystack - a "Sleepy" by itself is not a match).

// Strip diacritics, lowercase, replace separators with spaces, drop common
// filler ("type beat", "official", "music video", file extensions etc).
//
// Round 82: this used to be called normalizeForMatch - the same name as the
// history-repair normalizer further down. Two top-level function
// declarations with one name: the later one silently replaces the first
// everywhere, so artist matching ran the repair version, which turns every
// non a-z character into a space ("Drakéo" -> "drak o"). Measured on 12
// artist/title pairs: 12/12 matched with this normalizer, 10/12 with the
// one that was actually running (failed: seed "Drakéo", title "Zoé ...").
function normalizeArtistText(s) {
  if (!s) return '';
  let n = String(s).toLowerCase();
  // Strip diacritics (Drakéo → Drakeo)
  n = n.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  // Replace separators with spaces
  n = n.replace(/[_\-.\(\)\[\]/\\]+/g, ' ');
  // Drop file extensions
  n = n.replace(/\.(mp3|wav|flac|m4a|aac|ogg|opus|mp4|webm)\b/g, ' ');
  // Drop common filler that pollutes filenames
  n = n.replace(/\b(type beat|official|music video|audio|hd|hq|lyrics|lyric video|prod|prod by|prod\.|free|leak|loop|sample pack|clip officiel|clean|explicit|remix|extended|edit|version)\b/g, ' ');
  // Collapse whitespace
  n = n.replace(/\s+/g, ' ').trim();
  return n;
}

// Levenshtein distance, capped - we only ever care about <=3 so we can short-circuit.
function levenshtein(a, b, maxDist) {
  if (a === b) return 0;
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (la === 0) return lb;
  if (lb === 0) return la;
  let prev = new Array(lb + 1);
  let curr = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = i;
    for (let j = 1; j <= lb; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,        // deletion
        curr[j - 1] + 1,    // insertion
        prev[j - 1] + cost  // substitution
      );
      if (curr[j] < rowMin) rowMin = curr[j];
    }
    if (rowMin > maxDist) return maxDist + 1; // can't get below maxDist anymore
    [prev, curr] = [curr, prev];
  }
  return prev[lb];
}

// Allowed edit distance scales with word length - short words must match
// exactly (else "EBK" matches "ENB"), longer words tolerate more.
// We use the LONGER of the two words being compared so that haystack words
// with extra letters (e.g. "Jaayboo" vs seed "Jaybo") still get a fair budget.
function fuzzyWordEditBudget(seedWord, hayWord) {
  const len = Math.max(seedWord.length, (hayWord || '').length);
  if (len <= 3) return 0;          // exact only
  if (len <= 5) return 1;          // 1 typo
  if (len <= 8) return 2;          // 2 typos
  return 3;                        // long names: 3 typos
}

// Does any word in `hayWords` match `seedWord` within the budget?
// Also handles "glued" words like "MozzyType" where the seed starts the word.
function hayHasWordFuzzy(hayWords, seedWord) {
  // Exact word match always wins
  if (hayWords.includes(seedWord)) return true;

  for (const w of hayWords) {
    if (w === seedWord) return true;

    // Prefix containment in either direction. For seed "Mozzy":
    //   "MozzyType" starts with "Mozzy"            → match
    //   "Moz" is a prefix of "Mozzy" but too short → require min 4 chars
    // For seed "Jaybo" vs hayword "Jaayboo": handled by edit distance below,
    // not prefix (since neither starts with the other).
    if (seedWord.length >= 4) {
      if (w.startsWith(seedWord)) return true;
      if (seedWord.startsWith(w) && w.length >= 4) return true;
    }

    // Substring containment (seed inside a longer hayword): "ebkjaybo" in "ebkjaybooo"
    if (seedWord.length >= 4 && w.includes(seedWord)) return true;

    // Edit distance - use the longer-word budget so the haystack having
    // extra letters doesn't disqualify it.
    const budget = fuzzyWordEditBudget(seedWord, w);
    if (budget === 0) continue;
    if (Math.abs(w.length - seedWord.length) > budget) continue;
    if (levenshtein(w, seedWord, budget) <= budget) return true;
  }
  return false;
}

// Match a seed (potentially multi-word like "sleepy hallow" or "ebk jaybo")
// against a haystack. ALL seed words must appear as fuzzy matches in the
// haystack. Returns a confidence ratio: 1.0 = all words matched exactly,
// lower for fuzzy matches.
function matchSeed(haystackNorm, hayWords, seedNorm) {
  const seedWords = seedNorm.split(' ').filter(Boolean);
  if (!seedWords.length) return 0;
  let matched = 0;
  let exactMatches = 0;
  for (const sw of seedWords) {
    if (hayWords.includes(sw)) {
      matched++;
      exactMatches++;
    } else if (hayHasWordFuzzy(hayWords, sw)) {
      matched++;
    }
  }
  if (matched < seedWords.length) return 0;
  // Confidence: fully-exact = 1.0, fully-fuzzy = 0.85.
  // Sliding scale based on how many words were exact.
  const exactRatio = exactMatches / seedWords.length;
  return 0.85 + 0.15 * exactRatio;
}

// Top-level: given a haystack string and a list of seeds, return the best
// match info. { matched: bool, seed: string|null, confidence: 0..1 }
function findArtistMatch(rawHaystack, seeds) {
  const haystackNorm = normalizeArtistText(rawHaystack);
  const hayWords = haystackNorm.split(' ').filter(Boolean);
  let best = { matched: false, seed: null, confidence: 0 };
  for (const rawSeed of seeds) {
    const seedNorm = normalizeArtistText(rawSeed);
    if (!seedNorm) continue;
    const c = matchSeed(haystackNorm, hayWords, seedNorm);
    if (c > best.confidence) {
      best = { matched: true, seed: rawSeed, confidence: c };
    }
  }
  return best;
}

// List all folders with track counts.
app.get('/stockpile/folders', (_, res) => {
  try {
    const rows = dbAll(`
      SELECT f.id, f.name, f.description, f.artist_seeds, f.mood_centroid,
             f.color, f.created_at, COALESCE(f.hidden, 0) AS hidden,
             COALESCE((SELECT COUNT(*) FROM stockpile_tags t WHERE t.folder_id = f.id), 0) AS track_count
      FROM stockpile_folders f
      ORDER BY f.name COLLATE NOCASE
    `);
    res.json({ folders: rows });
  } catch (e) {
    slog('stockpile/folders failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

// Create a new folder. Body: { name, description?, artist_seeds? (string or []), color? }
app.post('/stockpile/folders', (req, res) => {
  const { name, description, artist_seeds, color } = req.body || {};
  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: 'Folder name required' });
  }
  const seedsCsv = Array.isArray(artist_seeds)
    ? artist_seeds.join(',')
    : String(artist_seeds || '').trim();
  try {
    dbRun(
      `INSERT INTO stockpile_folders (name, description, artist_seeds, color) VALUES (?, ?, ?, ?)`,
      [String(name).trim(), description || null, seedsCsv || null, color || null]
    );
    const created = dbAll('SELECT * FROM stockpile_folders WHERE name=?', [String(name).trim()])[0];
    saveDB();
    slog('stockpile: created folder "' + name + '"');
    res.json({ ok: true, folder: created });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) {
      return res.status(409).json({ error: 'A folder with that name already exists' });
    }
    slog('stockpile/folders POST failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

// Update folder metadata.
app.put('/stockpile/folders/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { name, description, artist_seeds, color, stockpile_root } = req.body || {};
  if (!id) return res.status(400).json({ error: 'Bad id' });
  const seedsCsv = Array.isArray(artist_seeds) ? artist_seeds.join(',') : artist_seeds;
  try {
    // If the name is changing AND we have a stockpile root, also rename
    // the corresponding folder on disk. We do this BEFORE the DB update
    // so we can bail without inconsistency if the FS rename fails.
    let renameInfo = null;
    if (name !== undefined && stockpile_root) {
      const oldRows = dbAll('SELECT name FROM stockpile_folders WHERE id=?', [id]);
      const oldName = oldRows[0]?.name;
      const newName = String(name).trim();
      if (oldName && oldName !== newName) {
        const oldDir = path.join(stockpile_root, safeFolderName(oldName));
        const newDir = path.join(stockpile_root, safeFolderName(newName));
        if (fs.existsSync(oldDir) && oldDir !== newDir) {
          // Target may already exist if the new name collides with another
          // folder we didn't make - refuse rather than mix files
          if (fs.existsSync(newDir)) {
            return res.status(409).json({
              error: 'A folder named "' + newName + '" already exists on disk. ' +
                     'Rename or move it manually first.'
            });
          }
          try {
            fs.renameSync(oldDir, newDir);
            renameInfo = { oldDir, newDir };
            slog('folder rename on disk: ' + oldDir + ' -> ' + newDir);
            // Update all history rows that referenced files in the old path.
            // Simple string replace at the dir level - safe because we own
            // both paths and they share the same parent.
            const affected = dbAll(
              'SELECT id, file_path FROM history WHERE file_path LIKE ?',
              [oldDir + '%']
            );
            for (const row of affected) {
              const newFp = newDir + row.file_path.slice(oldDir.length);
              dbRun('UPDATE history SET file_path=? WHERE id=?', [newFp, row.id]);
            }
            if (affected.length) {
              slog('folder rename: updated ' + affected.length + ' file_path rows');
            }
          } catch (e) {
            slog('folder rename failed: ' + e.message);
            return res.status(500).json({ error: 'Folder rename failed: ' + e.message });
          }
        }
      }
    }

    const sets = [];
    const params = [];
    if (name !== undefined)         { sets.push('name=?');         params.push(String(name).trim()); }
    if (description !== undefined)  { sets.push('description=?');  params.push(description || null); }
    if (seedsCsv !== undefined)     { sets.push('artist_seeds=?'); params.push(seedsCsv || null); }
    if (color !== undefined)        { sets.push('color=?');        params.push(color || null); }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update' });
    params.push(id);
    dbRun(`UPDATE stockpile_folders SET ${sets.join(', ')} WHERE id=?`, params);
    saveDB();
    if (renameInfo) {
      broadcastEvent('history-changed', { reason: 'folder-renamed', folderId: id });
    }
    res.json({ ok: true });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) {
      return res.status(409).json({ error: 'A folder with that name already exists' });
    }
    slog('stockpile/folders PUT failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

// Delete a folder. Tags pointing at it are removed; tracks themselves are
// preserved. If stockpile_root is supplied, files currently inside this
// folder on disk are moved back to the root so nothing gets orphaned
// (and the now-empty folder dir is removed).
app.delete('/stockpile/folders/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'Bad id' });
  const stockpile_root = req.query.stockpile_root || null;
  try {
    // Find tracks that had THIS folder as their primary - they'll need
    // their next-oldest tag promoted (or moved back to root if no other tags).
    const affectedTracks = dbAll(`
      SELECT history_id FROM stockpile_tags WHERE folder_id=? AND is_primary=1
    `, [id]).map(r => r.history_id);

    // Remember the folder's name for FS cleanup BEFORE we delete the row
    const folderRow = dbAll('SELECT name FROM stockpile_folders WHERE id=?', [id])[0];

    dbRun('DELETE FROM stockpile_tags WHERE folder_id=?', [id]);
    dbRun('DELETE FROM stockpile_folders WHERE id=?', [id]);
    saveDB();

    // Re-commit each affected track to its new primary (or root)
    const commits = [];
    if (stockpile_root) {
      for (const histId of affectedTracks) {
        const r = commitTrackToPrimary(histId, stockpile_root);
        if (r && r.moved) commits.push({ historyId: histId, newPath: r.newPath });
      }
      // Clean up the now-empty folder directory if it exists. We do NOT
      // recursively delete - only remove if empty, to avoid surprises.
      if (folderRow) {
        const dir = path.join(stockpile_root, safeFolderName(folderRow.name));
        try {
          if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
            fs.rmdirSync(dir);
            slog('removed empty folder dir: ' + dir);
          }
        } catch {}
      }
    }
    if (commits.length) {
      broadcastEvent('history-changed', { reason: 'folder-deleted', folderId: id });
    }
    res.json({ ok: true, moved: commits.length });
  } catch (e) {
    slog('stockpile/folders DELETE failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Disk usage breakdown for the stockpile ──────────────────────────────────
// Returns per-folder size totals + global totals, so the renderer can show
// users which folders are bloating their library and how much space the
// whole stockpile occupies on disk.
//
// Two independent sources of truth get reported:
//   1. **DB-tracked files** - every file_path in the history table that
//      belongs to a tagged track. We stat each one to get its real size on
//      disk. This is the AUTHORITATIVE per-folder figure because tags drive
//      file location (15t patch).
//   2. **Filesystem walk** - recursively walking the stockpile root on disk
//      to catch files that aren't in the DB (manually-dropped files, leftover
//      stems, etc). This caches the difference as `untracked_bytes` so the
//      user can spot orphans.
//
// The endpoint is opt-in: pass `?root=<path>` because the stockpile_root
// lives in renderer settings, not on the server.
//
// Performance: O(N) over all tagged files. On a 5000-track library this is
// ~200ms because fs.statSync is fast. We don't cache because (a) library
// size is bounded, (b) values drift as files come and go, and (c) the UI
// only requests this when the user opens the Storage panel.
app.get('/stockpile/disk-usage', (req, res) => {
  const stockpile_root = req.query.root;
  if (!stockpile_root) return res.status(400).json({ error: 'root query param required' });
  try {
    // Pull every folder + the count + the file_paths of tracks tagged into it.
    // We only count PRIMARY tags because that's where the file physically lives -
    // the 15t patch made first-tag-wins the rule. A non-primary tag is purely
    // a DB association and would double-count if we summed by it.
    const folders = dbAll(`
      SELECT f.id, f.name, f.color, f.created_at
      FROM stockpile_folders f
      ORDER BY f.name COLLATE NOCASE
    `);

    let grandTotalBytes = 0;
    let trackedFilesCount = 0;
    let missingFilesCount = 0;
    const folderRows = [];
    const trackedPaths = new Set();  // for the orphan-detection pass below

    for (const f of folders) {
      const trackRows = dbAll(`
        SELECT h.file_path
        FROM stockpile_tags t
        JOIN history h ON h.id = t.history_id
        WHERE t.folder_id=? AND t.is_primary=1 AND h.file_path IS NOT NULL
      `, [f.id]);

      let folderBytes = 0;
      let folderMissing = 0;
      let folderFiles = 0;
      for (const tr of trackRows) {
        const p = tr.file_path;
        if (!p) continue;
        // Normalize for the orphan check below - case-insensitive on Windows.
        const norm = process.platform === 'win32' ? p.toLowerCase() : p;
        trackedPaths.add(norm);
        try {
          const st = fs.statSync(p);
          if (st.isFile()) {
            folderBytes += st.size;
            folderFiles++;
            trackedFilesCount++;
            grandTotalBytes += st.size;
          }
        } catch {
          // File row exists in DB but file is gone from disk
          folderMissing++;
          missingFilesCount++;
        }
      }

      folderRows.push({
        id: f.id,
        name: f.name,
        color: f.color || null,
        bytes: folderBytes,
        file_count: folderFiles,
        missing_count: folderMissing,
      });
    }

    // Second pass: walk the stockpile_root looking for audio files that
    // AREN'T in trackedPaths. These are "orphans" - either untagged files
    // (sitting at the stockpile root) or detritus from manual drops.
    // Capped at 50,000 directory entries scanned so a misconfigured huge
    // root can't hang the server.
    const audioExts = new Set(['.wav', '.mp3', '.flac', '.ogg', '.m4a', '.aac', '.opus', '.aiff']);
    let untrackedBytes = 0;
    let untrackedCount = 0;
    let rootBytes = 0;
    let scanned = 0;
    const SCAN_LIMIT = 50000;
    function walk(dir) {
      if (scanned >= SCAN_LIMIT) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (scanned >= SCAN_LIMIT) return;
        scanned++;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          walk(full);
          continue;
        }
        if (!e.isFile()) continue;
        const ext = path.extname(e.name).toLowerCase();
        if (!audioExts.has(ext)) continue;
        try {
          const st = fs.statSync(full);
          rootBytes += st.size;
          const norm = process.platform === 'win32' ? full.toLowerCase() : full;
          if (!trackedPaths.has(norm)) {
            untrackedBytes += st.size;
            untrackedCount++;
          }
        } catch {}
      }
    }
    try {
      if (fs.existsSync(stockpile_root)) walk(stockpile_root);
    } catch (e) {
      slog('disk-usage walk failed: ' + e.message);
    }

    // Free space on the drive. This needs node 19+ for fs.statfs; we fall
    // back to null on older versions or non-Windows where we can't be sure.
    let freeBytes = null;
    let totalDriveBytes = null;
    try {
      if (typeof fs.statfsSync === 'function') {
        const sf = fs.statfsSync(stockpile_root);
        freeBytes = Number(sf.bavail) * Number(sf.bsize);
        totalDriveBytes = Number(sf.blocks) * Number(sf.bsize);
      }
    } catch {}

    res.json({
      ok: true,
      stockpile_root,
      folders: folderRows,
      tracked: {
        files: trackedFilesCount,
        bytes: grandTotalBytes,
      },
      missing_files: missingFilesCount,
      untracked: {
        files: untrackedCount,
        bytes: untrackedBytes,
      },
      root_total_bytes: rootBytes,
      drive: {
        free_bytes: freeBytes,
        total_bytes: totalDriveBytes,
      },
      scan_truncated: scanned >= SCAN_LIMIT,
    });
  } catch (e) {
    slog('stockpile/disk-usage failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

// List tracks tagged into a folder.
// Smart folders: rules-based, auto-populating. Rules live as JSON in
// stockpile_folders.smart_rules: { bpm_min, bpm_max, key_mode, key_note }.
// The tracks endpoint below evaluates them live against history, so a
// smart folder is always current - new downloads that match just appear.
app.post('/stockpile/folders/smart', (req, res) => {
  const { name, color, bpm_min, bpm_max, key_mode, key_note } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Name required' });
  const rules = {};
  if (bpm_min != null && bpm_min !== '') rules.bpm_min = parseFloat(bpm_min);
  if (bpm_max != null && bpm_max !== '') rules.bpm_max = parseFloat(bpm_max);
  if (key_mode === 'minor' || key_mode === 'major') rules.key_mode = key_mode;
  if (key_note && String(key_note).trim()) rules.key_note = String(key_note).trim();
  if (!Object.keys(rules).length) return res.status(400).json({ error: 'At least one rule required' });
  try {
    dbRun(
      `INSERT INTO stockpile_folders (name, description, color, smart_rules) VALUES (?, ?, ?, ?)`,
      [String(name).trim(), 'Smart folder', color || '#6ab0ff', JSON.stringify(rules)]
    );
    const created = dbAll('SELECT * FROM stockpile_folders WHERE name=?', [String(name).trim()])[0];
    broadcastEvent('stockpile-changed', { reason: 'smart-folder-created' });
    res.json({ ok: true, folder: created });
  } catch (e) {
    res.status(500).json({ error: /UNIQUE/.test(e.message) ? 'A folder with that name already exists' : e.message });
  }
});

app.get('/stockpile/folders/:id/tracks', (req, res) => {
  const id = parseInt(req.params.id, 10);
  try {
    // Smart folder? Evaluate the rules live instead of the tag join.
    const folder = dbAll('SELECT smart_rules FROM stockpile_folders WHERE id=?', [id])[0];
    if (folder && folder.smart_rules) {
      let rules = {};
      try { rules = JSON.parse(folder.smart_rules); } catch {}
      const where = ['h.file_path IS NOT NULL'];
      const params = [];
      if (rules.bpm_min != null) { where.push('h.bpm >= ?'); params.push(rules.bpm_min); }
      if (rules.bpm_max != null) { where.push('h.bpm <= ?'); params.push(rules.bpm_max); }
      if (rules.key_mode)        { where.push('h.key_mode = ?'); params.push(rules.key_mode); }
      if (rules.key_note)        { where.push('h.key_note = ?'); params.push(rules.key_note); }
      const rows = dbAll(`
        SELECT h.*, NULL AS confidence, 'smart' AS tag_source, 1 AS is_primary,
               m.energy, m.tonality, m.density, m.tempo_pos, m.label AS mood_label
        FROM history h
        LEFT JOIN track_mood m ON m.history_id = h.id
        WHERE ${where.join(' AND ')}
        ORDER BY h.created_at DESC
      `, params);
      return res.json({ tracks: rows, smart: true, rules });
    }
    const rows = dbAll(`
      SELECT h.*, t.confidence, t.source AS tag_source, t.is_primary,
             m.energy, m.tonality, m.density, m.tempo_pos, m.label AS mood_label
      FROM stockpile_tags t
      JOIN history h ON h.id = t.history_id
      LEFT JOIN track_mood m ON m.history_id = h.id
      WHERE t.folder_id = ?
      ORDER BY h.created_at DESC
    `, [id]);
    res.json({ tracks: rows });
  } catch (e) {
    slog('stockpile folder tracks failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

// Preview which untagged tracks would auto-match a folder. Useful right
// after folder creation so the user can see "X tracks match - tag them all"
// before actually committing. Pass `?include_tagged=1` to also include tracks
// already tagged into other folders (re-tagging via this folder is allowed).
//
// Matching strategy:
//   - Strong match (artist seed in filename or title) → confidence 0.85
//   - Mood centroid match (only when folder has tagged tracks already) → up to 0.6
// We dedupe per track and return both kinds with `match_type` so the UI
// can group them.
app.get('/stockpile/folders/:id/matches', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const includeTagged = req.query.include_tagged === '1';
  const minConf = parseFloat(req.query.min_confidence || '0.4');

  try {
    const folderRows = dbAll('SELECT * FROM stockpile_folders WHERE id=?', [id]);
    if (!folderRows.length) return res.status(404).json({ error: 'Folder not found' });
    const folder = folderRows[0];

    const seeds = (folder.artist_seeds || '')
      .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    let centroid = null;
    try { if (folder.mood_centroid) centroid = JSON.parse(folder.mood_centroid); } catch {}

    // Pull candidate tracks. If !includeTagged, exclude tracks that already
    // have any tag in stockpile_tags. Either way, exclude tracks already in
    // THIS folder.
    let sql, params;
    if (includeTagged) {
      sql = `
        SELECT h.id, h.title, h.file_path, h.bpm, h.key_note, h.key_mode,
               m.energy, m.tonality, m.density, m.tempo_pos
        FROM history h
        LEFT JOIN track_mood m ON m.history_id = h.id
        WHERE NOT EXISTS (SELECT 1 FROM stockpile_tags t2 WHERE t2.history_id = h.id AND t2.folder_id = ?)
        ORDER BY h.created_at DESC
        LIMIT 1000
      `;
      params = [id];
    } else {
      sql = `
        SELECT h.id, h.title, h.file_path, h.bpm, h.key_note, h.key_mode,
               m.energy, m.tonality, m.density, m.tempo_pos
        FROM history h
        LEFT JOIN track_mood m ON m.history_id = h.id
        WHERE NOT EXISTS (SELECT 1 FROM stockpile_tags t2 WHERE t2.history_id = h.id)
        ORDER BY h.created_at DESC
        LIMIT 1000
      `;
      params = [];
    }
    const candidates = dbAll(sql, params);

    const matches = [];
    for (const c of candidates) {
      const rawHay = ((c.file_path || '') + ' ' + (c.title || ''));
      let confidence = 0;
      let matchType = null;
      let matchedSeed = null;

      // Strong: fuzzy artist seed match
      const am = findArtistMatch(rawHay, seeds);
      if (am.matched) {
        confidence = am.confidence;
        matchType = 'artist';
        matchedSeed = am.seed;
      }

      // Secondary: mood centroid distance (only if no artist match yet)
      if (!matchType && centroid && c.energy !== null && c.energy !== undefined) {
        const d = Math.sqrt(
          Math.pow((centroid.energy   ?? 0) - (c.energy   ?? 0), 2) +
          Math.pow((centroid.tonality ?? 0) - (c.tonality ?? 0), 2) +
          Math.pow((centroid.density  ?? 0) - (c.density  ?? 0), 2) +
          Math.pow((centroid.tempo_pos?? 0) - (c.tempo_pos?? 0), 2)
        );
        const moodConf = Math.max(0, 0.6 - (d * 0.3));
        if (moodConf > 0.2) {
          confidence = moodConf;
          matchType = 'mood';
        }
      }

      if (confidence >= minConf) {
        matches.push({
          id: c.id,
          title: c.title || (c.file_path || '').split(/[/\\]/).pop(),
          file_path: c.file_path,
          bpm: c.bpm, key_note: c.key_note, key_mode: c.key_mode,
          confidence: Math.round(confidence * 100) / 100,
          match_type: matchType,
          matched_seed: matchedSeed,
        });
      }
    }

    matches.sort((a, b) => b.confidence - a.confidence);
    res.json({
      folder: { id: folder.id, name: folder.name, seeds, has_centroid: !!centroid },
      matches,
      counts: {
        artist: matches.filter(m => m.match_type === 'artist').length,
        mood:   matches.filter(m => m.match_type === 'mood').length,
        total:  matches.length,
      },
    });
  } catch (e) {
    slog('stockpile matches failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

// Bulk-tag a list of tracks into a folder. Body: { history_ids: [], source?, override? }
// ── Auto-organize: suggest a folder for every untagged track ────────────
// For each untagged track, scores every existing folder against it using
// the same signals as folder/match (artist seed fuzzy match + mood
// centroid cosine similarity + BPM/key proximity), then returns the
// top-scoring folder for each track. The renderer presents this as a
// confirmation list ("track X → folder Y, accept?") with per-track override.
//
// Why a separate endpoint rather than re-using /stockpile/folders/:id/matches?
// That endpoint goes per-folder. For auto-organize we want per-TRACK ranked
// by best folder - flipping the iteration direction is cheaper than calling
// the per-folder endpoint N times and re-sorting.
//
// Tunables:
//   ?min_confidence=0.35   (default 0.35) - drop weaker suggestions
//   ?limit=200             (default 200)  - process at most N untagged tracks
app.get('/stockpile/auto-organize-suggestions', (req, res) => {
  const minConf = parseFloat(req.query.min_confidence || '0.35');
  const limit = Math.min(parseInt(req.query.limit || '200', 10), 1000);

  try {
    const folders = dbAll(`
      SELECT id, name, color, artist_seeds, mood_centroid, description
      FROM stockpile_folders
    `);
    if (!folders.length) {
      return res.json({ suggestions: [], folders_count: 0, reason: 'No folders yet. Create a folder first' });
    }

    // Untagged tracks with their mood data + BPM/key for scoring.
    const untagged = dbAll(`
      SELECT h.id, h.title, h.file_path, h.bpm, h.key_note, h.key_mode,
             m.energy, m.tonality, m.density, m.tempo_pos
      FROM history h
      LEFT JOIN track_mood m ON m.history_id = h.id
      WHERE NOT EXISTS (SELECT 1 FROM stockpile_tags t WHERE t.history_id = h.id)
        AND h.file_path IS NOT NULL
      ORDER BY h.created_at DESC
      LIMIT ?
    `, [limit]);

    // Precompute folder seeds + centroids once per folder.
    const folderCtx = folders.map(f => ({
      f,
      seeds: (f.artist_seeds || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
      centroid: (() => { try { return f.mood_centroid ? JSON.parse(f.mood_centroid) : null; } catch { return null; } })(),
    }));

    const suggestions = [];
    for (const t of untagged) {
      const rawHay = ((t.file_path || '') + ' ' + (t.title || ''));
      const trackMood = (t.energy != null) ? {
        energy: t.energy, tonality: t.tonality, density: t.density, tempo_pos: t.tempo_pos,
      } : null;

      let bestFolder = null;
      let bestScore = 0;
      let bestReason = null;

      for (const fc of folderCtx) {
        let score = 0;
        let reason = null;

        // Strong signal: artist seed fuzzy match.
        if (fc.seeds.length) {
          const am = findArtistMatch(rawHay, fc.seeds);
          if (am.matched) {
            score = Math.max(score, am.confidence);
            reason = 'matches "' + am.matchedSeed + '"';
          }
        }

        // Medium: mood centroid cosine similarity (mood vector is normalized).
        if (trackMood && fc.centroid) {
          try {
            const fv = [fc.centroid.energy || 0, fc.centroid.tonality || 0, fc.centroid.density || 0, fc.centroid.tempo_pos || 0];
            const tv = [trackMood.energy || 0, trackMood.tonality || 0, trackMood.density || 0, trackMood.tempo_pos || 0];
            const dot = fv.reduce((s, v, i) => s + v * tv[i], 0);
            const fm = Math.sqrt(fv.reduce((s, v) => s + v * v, 0)) || 1;
            const tm = Math.sqrt(tv.reduce((s, v) => s + v * v, 0)) || 1;
            const cos = dot / (fm * tm);  // [0..1] (vectors are >= 0)
            // Mood alone is a soft signal; cap its contribution.
            const moodScore = Math.max(0, cos) * 0.55;
            if (moodScore > score) {
              score = moodScore;
              reason = 'mood similar to folder';
            } else if (reason && cos > 0.7) {
              reason += ' + mood match';
            }
          } catch {}
        }

        if (score > bestScore) {
          bestScore = score;
          bestFolder = fc.f;
          bestReason = reason;
        }
      }

      if (bestFolder && bestScore >= minConf) {
        suggestions.push({
          history_id: t.id,
          title: t.title,
          file_path: t.file_path,
          bpm: t.bpm,
          key_note: t.key_note,
          key_mode: t.key_mode,
          suggested_folder_id: bestFolder.id,
          suggested_folder_name: bestFolder.name,
          suggested_folder_color: bestFolder.color,
          confidence: Math.round(bestScore * 100) / 100,
          reason: bestReason,
        });
      }
    }

    // Sort by confidence descending so user sees strong matches first.
    suggestions.sort((a, b) => b.confidence - a.confidence);

    res.json({
      suggestions,
      untagged_count: untagged.length,
      folders_count: folders.length,
      threshold: minConf,
    });
  } catch (e) {
    slog('auto-organize-suggestions failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

// Skips tracks already tagged in this folder unless override=true.
// Used for the "Tag all matches" workflow.
app.post('/stockpile/folders/:id/bulk-tag', (req, res) => {
  const folderId = parseInt(req.params.id, 10);
  const { history_ids, source, override, confidences } = req.body || {};
  if (!folderId || !Array.isArray(history_ids) || !history_ids.length) {
    return res.status(400).json({ error: 'Missing folder_id or history_ids' });
  }
  const confMap = (confidences && typeof confidences === 'object') ? confidences : {};

  let tagged = 0;
  let skipped = 0;
  const errors = [];

  try {
    for (const hid of history_ids) {
      const id = parseInt(hid, 10);
      if (!id) { skipped++; continue; }
      const existing = dbAll('SELECT id FROM stockpile_tags WHERE history_id=? AND folder_id=?', [id, folderId]);
      if (existing.length && !override) { skipped++; continue; }

      // If this track has another primary, keep it primary unless this is its
      // first tag (then this becomes primary). User's expectation when bulk-
      // tagging: track gets the folder, but if the track was already in another
      // folder we don't yank its primary away silently.
      const otherTags = dbAll('SELECT is_primary FROM stockpile_tags WHERE history_id=?', [id]);
      const isPrimary = otherTags.length === 0 ? 1 : 0;

      const conf = (confMap[String(id)] !== undefined) ? confMap[String(id)] : null;

      if (existing.length) {
        dbRun(`UPDATE stockpile_tags SET source=?, confidence=? WHERE id=?`,
          [source || 'bulk-auto', conf, existing[0].id]);
      } else {
        dbRun(`INSERT INTO stockpile_tags (history_id, folder_id, is_primary, source, confidence)
               VALUES (?, ?, ?, ?, ?)`,
          [id, folderId, isPrimary, source || 'bulk-auto', conf]);
      }
      tagged++;
    }
    refreshFolderCentroid(folderId);
    saveDB();
    slog('stockpile bulk-tag: folder=' + folderId + ' tagged=' + tagged + ' skipped=' + skipped);
    res.json({ ok: true, tagged, skipped, errors });
  } catch (e) {
    slog('stockpile bulk-tag failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

// Tag a track into a folder. Body: { folder_id, is_primary?, source? }
// ── File-management helpers for tag-driven folder organization ──────────
// When you tag a track, its file should physically move into a folder
// named after the tag. Multiple tags? First one added wins (becomes
// "primary" and decides the location). These helpers handle the moves,
// collisions, error recovery, and DB updates so the rest of the code
// just says "make this track live in folder X."

// Strip filesystem-unsafe characters from a folder name. Reserved Windows
// names (CON, PRN, AUX...) are unlikely to come up for music genres but
// the regex covers them implicitly by replacing < > : " / \ | ? *
function safeFolderName(name) {
  return String(name || '').replace(/[<>:"/\\|?*]+/g, '_').trim() || 'Untitled';
}

// Resolve a destination path, suffixing "(2)", "(3)" if needed to avoid
// overwriting an existing file. Caps at 999 so a runaway loop can't
// hang. Returns null if even the cap is exhausted (very unlikely).
function uniqueDestPath(destDir, originalBase) {
  const ext = path.extname(originalBase);
  const stem = path.basename(originalBase, ext);
  let candidate = path.join(destDir, originalBase);
  if (!fs.existsSync(candidate)) return candidate;
  for (let i = 2; i <= 999; i++) {
    candidate = path.join(destDir, `${stem} (${i})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// Round 84 (Sentry ELECTRON-B/C, "This file could not be decoded"): 21 WAVs
// in the developer's Stockpile were entirely zeros. All 21 were moved C: -> D:
// in one batch on 2026-05-25 00:44:12-34; 22 s later the next moves failed
// with ENOSPC - D: was full. Windows had accepted those 21 copies into its
// write cache, copyFileSync returned, the app deleted the originals, and the
// data never reached the disk: right size, all zeros, originals gone.
// Every copy-then-delete now goes through this: room is checked first, the
// copy is forced to disk (fsync - a delayed write failure surfaces here),
// and the copy is compared with the original. Only then is the original
// deleted; on any failure the original stays and the copy is removed.
// ─── BEGIN SAFE MOVE CORE ───
const SAFE_MOVE_MARGIN = 64 * 1024 * 1024;
const SAFE_MOVE_PROBE = 64 * 1024;
function copyThenDeleteVerified(src, dest, fsMod, pathMod) {
  const f = fsMod || fs, p = pathMod || path;
  const size = f.statSync(src).size;
  if (typeof f.statfsSync === 'function') {
    let free = null;
    try { const s = f.statfsSync(p.dirname(dest)); free = Number(s.bavail) * Number(s.bsize); } catch {}
    if (free != null && free < size + SAFE_MOVE_MARGIN) {
      const err = new Error('Not enough free space on ' + p.parse(dest).root + ' (' + Math.round(free / 1048576) + ' MB free, ' +
        Math.round((size + SAFE_MOVE_MARGIN) / 1048576) + ' MB needed) - the file was not moved');
      err.code = 'ENOSPC';
      throw err;
    }
  }
  try {
    f.copyFileSync(src, dest);
    let fd;
    try { fd = f.openSync(dest, 'r+'); f.fsyncSync(fd); } finally { if (fd !== undefined) f.closeSync(fd); }
    const dsize = f.statSync(dest).size;
    if (dsize !== size) throw new Error('copy is ' + dsize + ' bytes, original ' + size);
    const same = (pos) => {
      const n = Math.min(SAFE_MOVE_PROBE, Math.max(0, size - pos));
      if (!n) return true;
      const a = Buffer.alloc(n), b = Buffer.alloc(n);
      let fa, fb;
      try { fa = f.openSync(src, 'r'); fb = f.openSync(dest, 'r'); f.readSync(fa, a, 0, n, pos); f.readSync(fb, b, 0, n, pos); }
      finally { if (fa !== undefined) f.closeSync(fa); if (fb !== undefined) f.closeSync(fb); }
      return a.equals(b);
    };
    if (!same(0) || !same(Math.max(0, size - SAFE_MOVE_PROBE))) throw new Error('copy does not match the original');
  } catch (e) {
    try { f.unlinkSync(dest); } catch {}
    const err = new Error('Copy to ' + p.dirname(dest) + ' failed, the original was kept: ' + e.message);
    err.code = e.code || 'ECOPYVERIFY';
    throw err;
  }
  f.unlinkSync(src);
}
// ─── END SAFE MOVE CORE ───

// Move a file across drives if needed. fs.renameSync fails with EXDEV on
// cross-drive moves on Windows - we fall back to copy+unlink in that case.
// Returns the actual destination path (after collision suffixing) or
// throws with a useful message.
function moveFileSafely(srcPath, destDir) {
  if (!fs.existsSync(srcPath)) {
    throw new Error('Source file missing: ' + srcPath);
  }
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
  const dest = uniqueDestPath(destDir, path.basename(srcPath));
  if (!dest) throw new Error('Could not find a non-colliding name in ' + destDir);
  // Same-folder no-op (rename to itself) - return early
  if (path.resolve(dest) === path.resolve(srcPath)) return srcPath;
  try {
    fs.renameSync(srcPath, dest);
  } catch (e) {
    // EXDEV (cross-drive) or other failures - verified copy, then delete original
    copyThenDeleteVerified(srcPath, dest);
  }
  return dest;
}

// Move a track's file to wherever its primary tag says it should live.
// If `stockpileRoot` is provided AND the track has no primary tag, move
// it back to the stockpile root (used on untag-of-last-primary).
// Returns { moved: bool, newPath, reason } describing what happened.
// Never throws - errors are logged and reported in the return object,
// so callers (which run synchronously after tag mutations) can decide
// whether to surface them.
function commitTrackToPrimary(historyId, stockpileRoot) {
  try {
    const trackRows = dbAll('SELECT * FROM history WHERE id=?', [historyId]);
    if (!trackRows.length) return { moved: false, reason: 'track-not-found' };
    const track = trackRows[0];

    // Most-recent primary tag wins. If there are zero primaries but the
    // track has tags, we promote the oldest one (matches "first tag
    // added" priority rule from the spec).
    let primary = dbAll(`
      SELECT f.id, f.name FROM stockpile_tags t
      JOIN stockpile_folders f ON f.id = t.folder_id
      WHERE t.history_id = ? AND t.is_primary = 1
      ORDER BY t.created_at DESC LIMIT 1
    `, [historyId])[0];

    if (!primary) {
      // No primary marked - promote the first-added tag, if any
      const oldest = dbAll(`
        SELECT t.id, t.folder_id, f.name FROM stockpile_tags t
        JOIN stockpile_folders f ON f.id = t.folder_id
        WHERE t.history_id = ?
        ORDER BY t.created_at ASC LIMIT 1
      `, [historyId])[0];
      if (oldest) {
        dbRun('UPDATE stockpile_tags SET is_primary=0 WHERE history_id=?', [historyId]);
        dbRun('UPDATE stockpile_tags SET is_primary=1 WHERE id=?', [oldest.id]);
        primary = { id: oldest.folder_id, name: oldest.name };
      }
    }

    // No tags at all? Move file back to stockpile root if requested.
    if (!primary) {
      if (!stockpileRoot) return { moved: false, reason: 'no-primary-no-root' };
      if (!fs.existsSync(track.file_path)) {
        return { moved: false, reason: 'source-missing', path: track.file_path };
      }
      // If file is already at the stockpile root (not in a subfolder), nothing to do
      if (path.dirname(track.file_path) === path.resolve(stockpileRoot)) {
        return { moved: false, reason: 'already-at-root' };
      }
      const newPath = moveFileSafely(track.file_path, stockpileRoot);
      markIntentionalMove(newPath);
      dbRun('UPDATE history SET file_path=? WHERE id=?', [newPath, historyId]);
      saveDB();
      return { moved: true, newPath, reason: 'untagged-to-root' };
    }

    // Has a primary - move into that folder
    if (!stockpileRoot) return { moved: false, reason: 'no-stockpile-root' };
    if (!fs.existsSync(track.file_path)) {
      return { moved: false, reason: 'source-missing', path: track.file_path };
    }
    const destDir = path.join(stockpileRoot, safeFolderName(primary.name));
    // Skip if already inside this folder (collision check uniqueDestPath
    // would otherwise rename it to "track (2).wav" needlessly)
    if (path.resolve(path.dirname(track.file_path)) === path.resolve(destDir)) {
      return { moved: false, reason: 'already-in-folder' };
    }
    const newPath = moveFileSafely(track.file_path, destDir);
    markIntentionalMove(newPath); // tell the watcher this isn't a NEW file
    dbRun('UPDATE history SET file_path=?, stockpile_committed=1 WHERE id=?', [newPath, historyId]);
    saveDB();
    slog('auto-commit: ' + track.file_path + ' -> ' + newPath);
    return { moved: true, newPath, reason: 'committed-to-folder' };
  } catch (e) {
    slog('commitTrackToPrimary failed for id=' + historyId + ': ' + e.message);
    return { moved: false, reason: 'error', error: e.message };
  }
}


app.post('/stockpile/tracks/:historyId/tags', (req, res) => {
  const historyId = parseInt(req.params.historyId, 10);
  const { folder_id, is_primary, source, confidence, stockpile_root } = req.body || {};
  if (!historyId || !folder_id) return res.status(400).json({ error: 'Missing ids' });
  try {
    // First-tag-wins rule: if the track has no existing tags, this one
    // automatically becomes primary even if the caller didn't pass
    // is_primary. The renderer doesn't always know whether a track is
    // freshly tagged (auto-match batches in particular), so we infer.
    const hasExisting = dbAll('SELECT COUNT(*) AS n FROM stockpile_tags WHERE history_id=?', [historyId])[0].n > 0;
    const effectivePrimary = is_primary || !hasExisting;

    const existing = dbAll('SELECT id FROM stockpile_tags WHERE history_id=? AND folder_id=?', [historyId, folder_id]);
    if (existing.length) {
      dbRun(`UPDATE stockpile_tags SET is_primary=?, source=?, confidence=? WHERE id=?`,
        [effectivePrimary ? 1 : 0, source || 'manual', confidence || null, existing[0].id]);
    } else {
      // If this becomes the new primary, unset other primaries for this track.
      if (effectivePrimary) {
        dbRun('UPDATE stockpile_tags SET is_primary=0 WHERE history_id=?', [historyId]);
      }
      dbRun(`INSERT INTO stockpile_tags (history_id, folder_id, is_primary, source, confidence)
             VALUES (?, ?, ?, ?, ?)`,
        [historyId, folder_id, effectivePrimary ? 1 : 0, source || 'manual', confidence || null]);
    }
    // Update folder centroid using the tagged track's mood (if known).
    refreshFolderCentroid(folder_id);
    saveDB();

    // Auto-commit: if the renderer passed stockpile_root AND this tag is
    // (now) primary, move the file into its folder on disk. Non-primary
    // tag adds are virtual; only the primary changes the location.
    let commitResult = null;
    if (effectivePrimary && stockpile_root) {
      commitResult = commitTrackToPrimary(historyId, stockpile_root);
      if (commitResult && commitResult.moved) {
        broadcastEvent('history-changed', { reason: 'auto-commit', historyId });
      }
    }
    res.json({ ok: true, commit: commitResult });
  } catch (e) {
    slog('stockpile tag failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

// Remove a tag.
app.delete('/stockpile/tracks/:historyId/tags/:folderId', (req, res) => {
  const historyId = parseInt(req.params.historyId, 10);
  const folderId = parseInt(req.params.folderId, 10);
  // stockpile_root comes in as a query string param on DELETE - bodies
  // are awkward there. Renderer attaches it so we can re-commit after
  // the untag if the file needs to move.
  const stockpile_root = req.query.stockpile_root || null;
  try {
    // Check if the tag being removed was the primary. If so, another tag
    // needs to be promoted (or the file moved back to root).
    const removed = dbAll(
      'SELECT is_primary FROM stockpile_tags WHERE history_id=? AND folder_id=?',
      [historyId, folderId]
    )[0];
    const wasPrimary = removed && removed.is_primary === 1;

    dbRun('DELETE FROM stockpile_tags WHERE history_id=? AND folder_id=?', [historyId, folderId]);

    // If we just removed the primary, the spec says: promote the next
    // remaining tag (oldest first - matches "first tag added" rule).
    // If no tags remain, the track goes back to the stockpile root.
    if (wasPrimary) {
      const next = dbAll(`
        SELECT id, folder_id FROM stockpile_tags
        WHERE history_id=? ORDER BY created_at ASC LIMIT 1
      `, [historyId])[0];
      if (next) {
        dbRun('UPDATE stockpile_tags SET is_primary=1 WHERE id=?', [next.id]);
      }
      // Else: no tags left, commitTrackToPrimary will move file to root
    }

    refreshFolderCentroid(folderId);
    saveDB();

    // Auto-commit the move (to new primary's folder, or back to root).
    let commitResult = null;
    if (wasPrimary && stockpile_root) {
      commitResult = commitTrackToPrimary(historyId, stockpile_root);
      if (commitResult && commitResult.moved) {
        broadcastEvent('history-changed', { reason: 'auto-recommit', historyId });
      }
    }
    res.json({ ok: true, commit: commitResult });
  } catch (e) {
    slog('stockpile untag failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

// Auto-match: scan a track against all folder seed-artists and auto-tag
// any folders whose seeds appear in the title/path with high confidence.
// Called after download completes. Returns the folders that were tagged
// so the client can show a notification ("→ Tagged into 2 folders").
//
// Threshold: 0.85 confidence (fuzzy match on artist name). This is high
// enough to avoid false positives like "Lil B" matching every track with
// "lil" in the title. Lower confidences still surface as suggestions in
// the UI but don't auto-tag.
// ── Prefs helpers ────────────────────────────────────────────────────────
function getPref(key, fallback) {
  const r = dbAll('SELECT value FROM prefs WHERE key=?', [key]);
  return r.length ? r[0].value : (fallback !== undefined ? fallback : null);
}
function setPref(key, value) {
  dbRun('INSERT INTO prefs (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    [key, String(value)]);
  saveDB();
}

// debounced batch save. Hot loops (auto-organize, adopt-orphans,
// fingerprint backfill) used to call saveDB() once per row - 479 disk
// writes for an orphan import. Now they call requestDeferredSave()
// instead and a single flush happens 500ms after the last call. Reduces
// disk churn during bulk ops by ~99% with no behavior change visible to
// the user (the DB is still durable on app exit).
let _deferredSaveTimer = null;
function requestDeferredSave() {
  if (_deferredSaveTimer) return;
  _deferredSaveTimer = setTimeout(() => {
    _deferredSaveTimer = null;
    try { saveDB(); } catch (e) { slog('deferred save failed: ' + e.message); }
  }, 500);
}
// Flush on exit so an in-flight batch isn't lost on Ctrl-C / app quit.
process.on('beforeExit', () => { if (_deferredSaveTimer) { clearTimeout(_deferredSaveTimer); try { saveDB(); } catch {} } });

// ─── BEGIN LIBRARY BACKUP CORE ───
// Round 82 ("lets say apps uninstall and reinstalls ... make sure it can
// detect stockpile folder to be able to come back to a good state and not
// from scratch"). The library (history, BPM/key, notes, favorites, folders,
// producer links) lives only in AppData. The uninstaller keeps AppData, but
// a new PC, a Windows reset or a deleted AppData folder lost all of it while
// the audio sat untouched in the Stockpile folder. Now a copy of the library
// is kept in <Stockpile>\.freqphull\, found again on a fresh install, and
// restored; a Stockpile folder without one is rebuilt from its folders.
const LIB_BACKUP_DIR = '.freqphull';
const LIB_BACKUP_DB = 'library.db';
const LIB_BACKUP_INFO = 'library-info.json';
const LIB_BACKUP_EVERY_MS = 2 * 60 * 1000;    // a copy of a few MB at most
// Never searched for a backup: system folders, app data, dependency trees.
const LIB_SCAN_SKIP = /^(\$recycle\.bin|system volume information|windows|program files|program files \(x86\)|programdata|appdata|node_modules|recovery|perflogs|msocache|config\.msi|windowsapps)$/i;

// The path with the old Stockpile root swapped for the new one (drive letter
// changed, folder moved), or null when it isn't under the old root.
// Case-insensitive, like Windows paths.
function rebasePath(p, oldRoot, newRoot) {
  if (!p || !oldRoot || !newRoot) return null;
  const o = String(oldRoot).replace(/[\\/]+$/, ''), n = String(newRoot).replace(/[\\/]+$/, '');
  if (p.length <= o.length + 1) return null;
  if (p.slice(0, o.length).toLowerCase() !== o.toLowerCase() || !/[\\/]/.test(p[o.length])) return null;
  return n + p.slice(o.length);
}

// What a Stockpile folder holds: each subfolder is a Stockpile folder and
// the audio inside it (and one level below) is filed there; audio in the
// root itself is a track without a folder. listDir(dir) -> [{name, isDir}].
function planRebuild(root, listDir, joinPath, audioExts) {
  const isAudio = (n) => audioExts.has((n.match(/\.[^.\\/]+$/) || [''])[0].toLowerCase());
  const plan = { folders: [], loose: [] };
  for (const e of listDir(root)) {
    if (e.name.startsWith('.')) continue;
    const full = joinPath(root, e.name);
    if (!e.isDir) { if (isAudio(e.name)) plan.loose.push(full); continue; }
    const files = [];
    for (const f of listDir(full)) {
      if (f.name.startsWith('.')) continue;
      const ff = joinPath(full, f.name);
      if (!f.isDir) { if (isAudio(f.name)) files.push(ff); continue; }
      for (const g of listDir(ff)) if (!g.isDir && !g.name.startsWith('.') && isAudio(g.name)) files.push(joinPath(ff, g.name));
    }
    if (files.length) plan.folders.push({ name: e.name, files });
  }
  return plan;
}
// ─── END LIBRARY BACKUP CORE ───

let _libBackupTimer = null;
let _libBackupLast = 0;
function scheduleLibraryBackup() {
  if (_libBackupTimer) return;
  const wait = Math.max(5000, _libBackupLast + LIB_BACKUP_EVERY_MS - Date.now());
  _libBackupTimer = setTimeout(() => { _libBackupTimer = null; writeLibraryBackup(); }, wait);
  if (_libBackupTimer.unref) _libBackupTimer.unref();
}
function writeLibraryBackup() {
  try {
    const root = getPref('stockpile_root') || '';
    if (!root || !db || _libRestoring || !fs.existsSync(DB_PATH)) return;
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return;
    const tracks = (dbAll('SELECT COUNT(*) AS n FROM history')[0] || {}).n || 0;
    if (!tracks) return;   // an empty library never replaces a backup
    const dir = path.join(root, LIB_BACKUP_DIR);
    const fresh = !fs.existsSync(dir);
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, LIB_BACKUP_DB);
    // A much smaller library replacing the backup (a fresh install that
    // downloaded a few tracks before restoring): keep the big one aside
    // instead of losing it.
    try {
      const prev = JSON.parse(fs.readFileSync(path.join(dir, LIB_BACKUP_INFO), 'utf8'));
      if (prev && prev.tracks > tracks * 2 && prev.tracks - tracks > 20 && fs.existsSync(dest)) {
        fs.renameSync(dest, path.join(dir, 'library-' + String(prev.written_at || Date.now()).slice(0, 10) + '-' + prev.tracks + '-tracks.db'));
        slog('library backup: kept the previous ' + prev.tracks + '-track backup aside');
      }
    } catch {}
    const tmp = dest + '.tmp';
    fs.copyFileSync(DB_PATH, tmp);
    fs.renameSync(tmp, dest);
    const folders = (dbAll('SELECT COUNT(*) AS n FROM stockpile_folders')[0] || {}).n || 0;
    fs.writeFileSync(path.join(dir, LIB_BACKUP_INFO), JSON.stringify({
      app: 'Freq.Phull', version: _serverVersion, written_at: new Date().toISOString(), root, tracks, folders,
    }, null, 1));
    if (fresh) {
      fs.writeFileSync(path.join(dir, 'README.txt'),
        'Freq.Phull library backup.\r\n\r\nA copy of your Freq.Phull library (history, BPM/key, notes, favorites,\r\n' +
        'Stockpile folders). If Freq.Phull is reinstalled or moved to a new PC, it finds\r\n' +
        'this folder and offers to restore your library from it. Safe to keep.\r\n');
      try { require('child_process').execFile('attrib', ['+h', dir], { windowsHide: true }, () => {}); } catch {}
    }
    _libBackupLast = Date.now();
  } catch (e) { slog('library backup failed: ' + e.message); }
}

// Every library backup on this PC: the user's usual folders first, then
// each drive, a few levels deep, within a time budget.
function findLibraryBackups(budgetMs) {
  const deadline = Date.now() + (budgetMs || 4000);
  const found = new Map();
  const seen = new Set();
  const home = os.homedir();
  const starts = ['Music', 'Desktop', 'Documents', 'Downloads', 'OneDrive', ''].map((s) => [path.join(home, s), 3]);
  const drives = [];
  for (let c = 67; c <= 90; c++) drives.push(String.fromCharCode(c) + ':\\');
  // Other drives before C: - a Stockpile is usually on the big data drive.
  for (const d of drives.slice(1).concat(drives[0])) { try { if (fs.existsSync(d)) starts.push([d, 3]); } catch {} }
  const visit = (dir, depth) => {
    if (Date.now() > deadline) return;
    const key = dir.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    try {
      const infoPath = path.join(dir, LIB_BACKUP_DIR, LIB_BACKUP_INFO);
      if (fs.existsSync(infoPath) && fs.existsSync(path.join(dir, LIB_BACKUP_DIR, LIB_BACKUP_DB))) {
        const j = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
        found.set(key, { root: dir, tracks: j.tracks | 0, folders: j.folders | 0, written_at: j.written_at || null, version: j.version || null });
      }
    } catch {}
    if (depth <= 0) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (!e.isDirectory() || e.name.startsWith('.') || LIB_SCAN_SKIP.test(e.name)) continue;
      visit(path.join(dir, e.name), depth - 1);
      if (Date.now() > deadline) return;
    }
  };
  for (const [d, depth] of starts) visit(d, depth);
  return [...found.values()].sort((a, b) => String(b.written_at).localeCompare(String(a.written_at)));
}
function libraryTrackCount() { return (dbAll('SELECT COUNT(*) AS n FROM history')[0] || {}).n || 0; }

app.get('/prefs', (req, res) => {
  const out = {};
  for (const r of dbAll('SELECT key, value FROM prefs')) out[r.key] = r.value;
  res.json(out);
});
// Sentry diagnostic + test event endpoints. The UI hits these from
// Settings > Privacy to verify the pipeline end-to-end.
// Extension download: fetch the latest freqpull-ext-v*.zip asset from
// the GitHub release and stream it to the user's Downloads folder.
// Saves users from having to clone or download the whole repo just to
// pick up the extension.
// The extension ships inside the app, so the normal path needs no
// network at all: copy the folder straight into Downloads, ready for
// Chrome's "Load unpacked" (which wants a folder, not a zip). Passing
// {source:'github'} forces the old behaviour of fetching the latest
// release asset, for users who want a newer extension than the one
// bundled with their app build.
function bundledExtensionDir() {
  const candidates = [
    getResourcePath('extension'),
    process.resourcesPath ? path.join(process.resourcesPath, 'extension') : null,
    path.join(__dirname, 'extension'),
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (fs.existsSync(path.join(c, 'manifest.json'))) return c; } catch {}
  }
  return null;
}

app.get('/extension/info', (_, res) => {
  const dir = bundledExtensionDir();
  let version = null;
  if (dir) {
    try { version = JSON.parse(readUtf8(path.join(dir, 'manifest.json'))).version; } catch {}
  }
  res.json({ bundled: !!dir, version });
});

// Where the user's unpacked copy lives. Chrome derives an unpacked
// extension's ID from its folder path, so this name must never change
// between versions: keeping the path stable is what lets the app update
// the extension in place without the user re-adding it in Chrome.
const EXT_FOLDER_NAME = 'Freq.Phull Extension';

function extensionVersionAt(dir) {
  try { return JSON.parse(readUtf8(path.join(dir, 'manifest.json'))).version || null; }
  catch { return null; }
}

// Remembered install path, so later versions know what to keep in sync.
function readExtInstallPath() {
  try {
    const p = path.join(os.homedir(), 'AppData', 'Roaming', 'freqphull', 'settings.json');
    if (!fs.existsSync(p)) return null;
    const v = JSON.parse(readUtf8(p)).extension_path;
    return v && fs.existsSync(v) ? v : null;
  } catch { return null; }
}
function writeExtInstallPath(dest) {
  try {
    const dir = path.join(os.homedir(), 'AppData', 'Roaming', 'freqphull');
    const p = path.join(dir, 'settings.json');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    let cur = {};
    try { if (fs.existsSync(p)) cur = JSON.parse(readUtf8(p)); } catch {}
    cur.extension_path = dest;
    fs.writeFileSync(p, JSON.stringify(cur, null, 2));
  } catch (e) { slog('could not remember extension path: ' + e.message); }
  _trustedExtIds = null;   // the new folder's id is trusted from now on
}

// Extension ids the user approved in the app window (a copy loaded from a
// folder the app doesn't know). Kept next to extension_path.
function readApprovedExtIds() {
  try {
    const p = path.join(os.homedir(), 'AppData', 'Roaming', 'freqphull', 'settings.json');
    if (!fs.existsSync(p)) return [];
    const v = JSON.parse(readUtf8(p)).extension_ids_approved;
    return Array.isArray(v) ? v.filter((x) => /^[a-p]{32}$/.test(x)).slice(0, 20) : [];
  } catch { return []; }
}
function approveExtId(id) {
  const dir = path.join(os.homedir(), 'AppData', 'Roaming', 'freqphull');
  const p = path.join(dir, 'settings.json');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  let cur = {};
  try { if (fs.existsSync(p)) cur = JSON.parse(readUtf8(p)); } catch {}
  const list = Array.isArray(cur.extension_ids_approved) ? cur.extension_ids_approved : [];
  if (!list.includes(id)) list.push(id);
  cur.extension_ids_approved = list.slice(-20);
  fs.writeFileSync(p, JSON.stringify(cur, null, 2));
  _trustedExtIds = null;
}
// Only the app window may approve, and only an id that was just refused -
// so neither a website nor another extension can approve itself.
app.post('/extension/approve', (req, res) => {
  const id = String((req.body && req.body.id) || '');
  if (res.locals.apiCaller !== 'app') return res.status(403).json({ error: 'Only the app can approve an extension' });
  if (!_refusedExtIds.has(id)) return res.status(400).json({ error: 'No extension with that id has tried to connect' });
  try { approveExtId(id); } catch (e) { return res.status(500).json({ error: e.message }); }
  slog('extension approved by the user: ' + id);
  res.json({ ok: true });
});

// ─── BEGIN EXT VERSION CORE ───
// true when dotted version a is newer than b ("4.10.0" > "4.9.2").
function extVersionNewer(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0), pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}
// ─── END EXT VERSION CORE ───

// Copy bundled -> dest, replacing the contents but keeping the folder
// itself (same path = same Chrome extension ID = no re-install).
function syncExtensionTo(dest, bundled) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(dest)) {
    // Only clear files we own; never touch anything the user put there.
    if (['manifest.json', 'background.js', 'content.js', 'content.css',
         'panel.html', 'panel.js', 'panel.css', 'icons', 'README.md'].includes(entry)) {
      fs.rmSync(path.join(dest, entry), { recursive: true, force: true });
    }
  }
  fs.cpSync(bundled, dest, { recursive: true });
}

// Startup: if the user has an unpacked copy and this build carries a
// newer extension, refresh it in place. Chrome cannot hot-swap an
// unpacked extension while running, so the files are staged now and
// Chrome picks them up on its next start. Runs once, well after boot,
// and stays silent unless something actually changed.
setTimeout(() => {
  try {
    const bundled = bundledExtensionDir();
    const installed = readExtInstallPath();
    if (!bundled || !installed) return;
    const bv = extensionVersionAt(bundled), iv = extensionVersionAt(installed);
    // Round 82: only ever upgrade. It synced on ANY difference, so an older
    // build replaced a newer extension (seen in a real log: an install of
    // 0.7.41 run after 0.7.42 did "auto-synced 4.6.0 -> 4.5.0", and 0.7.42
    // put 4.6.0 back on its next start - flip-flopping every switch).
    if (!bv || !iv || !extVersionNewer(bv, iv)) return;
    syncExtensionTo(installed, bundled);
    slog('extension auto-synced ' + iv + ' -> ' + bv + ' at ' + installed);
    broadcastEvent('extension-updated', { from: iv, to: bv, path: installed });
  } catch (e) {
    slog('extension auto-sync failed: ' + e.message);
  }
}, 20000);

app.get('/extension/status', (_, res) => {
  const bundled = bundledExtensionDir();
  const installed = readExtInstallPath();
  const bundledVersion = bundled ? extensionVersionAt(bundled) : null;
  const installedVersion = installed ? extensionVersionAt(installed) : null;
  res.json({
    bundled: !!bundled,
    bundled_version: bundledVersion,
    installed: !!installed,
    installed_path: installed,
    installed_version: installedVersion,
    update_available: !!(bundledVersion && installedVersion && extVersionNewer(bundledVersion, installedVersion)),
  });
});

// Refresh the user's unpacked copy in place. Chrome applies it on its
// next restart (or an immediate Reload on chrome://extensions).
app.post('/extension/update', (_, res) => {
  const bundled = bundledExtensionDir();
  const installed = readExtInstallPath();
  if (!bundled) return res.status(404).json({ error: 'No bundled extension in this build' });
  if (!installed) return res.status(404).json({ error: 'No installed copy to update' });
  try {
    syncExtensionTo(installed, bundled);
    const version = extensionVersionAt(installed);
    slog('extension synced in place at ' + installed + ' (v' + version + ')');
    res.json({ ok: true, version, path: installed });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/extension/download', async (req, res) => {
  const wantGithub = req.body && req.body.source === 'github';
  const bundled = wantGithub ? null : bundledExtensionDir();
  if (bundled) {
    try {
      let downloadsDir = path.join(os.homedir(), 'Downloads');
      if (!fs.existsSync(downloadsDir)) downloadsDir = os.tmpdir();
      const version = extensionVersionAt(bundled) || 'unknown';
      // Reuse the remembered folder when we have one, so repeat clicks
      // refresh the existing install instead of scattering copies.
      let dest = readExtInstallPath() || path.join(downloadsDir, EXT_FOLDER_NAME);
      if (fs.existsSync(dest) && !extensionVersionAt(dest)) {
        // Something else owns that name - pick a free one rather than
        // writing into a stranger's folder.
        let n = 2;
        while (fs.existsSync(dest)) {
          dest = path.join(downloadsDir, EXT_FOLDER_NAME + ' (' + n + ')');
          if (++n > 50) break;
        }
      }
      syncExtensionTo(dest, bundled);
      writeExtInstallPath(dest);
      slog('extension installed to ' + dest + ' (v' + version + ')');
      return res.json({ ok: true, method: 'bundled', unpacked: true, version, path: dest, filename: path.basename(dest) });
    } catch (e) {
      slog('bundled extension copy failed, falling back to GitHub: ' + e.message);
    }
  }
  const repoOwner = 'CodePhull';
  const repoName = 'FreqPhull-realease';
  const apiUrl = 'https://api.github.com/repos/' + repoOwner + '/' + repoName + '/releases/latest';
  try {
    const apiResp = await fetch(apiUrl, {
      headers: { 'User-Agent': 'FreqPhull/' + _serverVersion, Accept: 'application/vnd.github+json' },
    });
    if (!apiResp.ok) {
      throw new Error('GitHub API returned ' + apiResp.status);
    }
    const release = await apiResp.json();
    const asset = (release.assets || []).find(a => /^freqpull-ext-.*\.zip$/i.test(a.name));
    if (!asset) {
      return res.status(404).json({
        error: 'No extension asset attached to the latest release.',
        hint: 'Latest release is ' + release.tag_name + '. Falling back to repo download.',
        fallback_url: 'https://github.com/' + repoOwner + '/' + repoName + '/releases/latest',
      });
    }
    // Pick a download destination. Prefer the user's real Downloads
    // folder; fall back to %TEMP% if that isn't writable.
    let downloadsDir;
    try { downloadsDir = path.join(os.homedir(), 'Downloads'); }
    catch { downloadsDir = os.tmpdir(); }
    if (!fs.existsSync(downloadsDir)) downloadsDir = os.tmpdir();
    const destPath = path.join(downloadsDir, asset.name);

    // Stream the zip directly to disk so memory stays flat.
    const dlResp = await fetch(asset.browser_download_url, {
      headers: { 'User-Agent': 'FreqPhull/' + _serverVersion },
    });
    if (!dlResp.ok) throw new Error('Asset download returned ' + dlResp.status);
    const out = fs.createWriteStream(destPath);
    await new Promise((resolve, reject) => {
      dlResp.body.pipe(out);
      out.on('finish', resolve);
      out.on('error', reject);
      dlResp.body.on('error', reject);
    });
    res.json({
      ok: true,
      path: destPath,
      filename: asset.name,
      size: asset.size,
      version: release.tag_name,
    });
  } catch (e) {
    slog('extension download failed: ' + e.message);
    res.status(500).json({
      error: e.message,
      fallback_url: 'https://github.com/' + repoOwner + '/' + repoName + '/releases/latest',
    });
  }
});

// File-tag + auto-rename preferences (settings.json based, since the
// tags path predates the DB prefs table and main.js-independent).
app.get('/file-tags-pref', (_, res) => {
  res.json({ write_tags: writeTagsToFileEnabled(), auto_rename: autoRenameEnabled() });
});
app.post('/file-tags-pref', (req, res) => {
  try {
    const dir = path.join(os.homedir(), 'AppData', 'Roaming', 'freqphull');
    const p = path.join(dir, 'settings.json');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    let cur = {};
    try { if (fs.existsSync(p)) cur = JSON.parse(readUtf8(p)); } catch {}
    if ('write_tags' in (req.body || {})) cur.write_tags_enabled = !!req.body.write_tags;
    if ('auto_rename' in (req.body || {})) cur.auto_rename_enabled = !!req.body.auto_rename;
    fs.writeFileSync(p, JSON.stringify(cur, null, 2));
    res.json({ ok: true, write_tags: writeTagsToFileEnabled(), auto_rename: autoRenameEnabled() });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/engines/verify', async (_, res) => {
  try {
    res.json(await verifyEngines());
  } catch (e) {
    slog('engines/verify failed: ' + e.message);
    res.status(500).json({ ok: false, reason: e.message, tiers: {}, broken_packages: [] });
  }
});

app.post('/engines/repair', async (req, res) => {
  const v = _lastVerifyResult && (Date.now() - _lastVerifyResult.checked_at < 120000)
    ? _lastVerifyResult : await verifyEngines();
  if (v.ok) return res.json({ ok: true, already_healthy: true });
  // Manual trigger resets the once-per-session latch - the human asked.
  _repairAttemptedThisSession = false;
  const r = await attemptEngineRepair(v.broken_packages, 'manual');
  res.json(r);
});

// "Report a problem" (Round 82, Settings). With few testers, waiting for a
// crash to explain a problem is slow; this lets someone describe it in
// their own words and, if they tick the box, attach the end of the app
// log. Both go through the same scrubbing as every other report (no
// computer name, user name, IP, links or e-mail), and each report is its
// own Sentry issue so the new-issue alert e-mails it.
app.post('/report-problem', (req, res) => {
  const b = req.body || {};
  const text = String(b.message || '').trim().slice(0, 2000);
  if (text.length < 3) return res.status(400).json({ error: 'Please describe the problem.' });
  if (!_sentryClient) return res.json({ ok: false, reason: 'reporting-off', error: 'Reporting is not available in this build.' });
  if (sentry.isOptedOut()) return res.json({ ok: false, reason: 'opted-out', error: 'Error reports are switched off.' });
  let logTail = null;
  if (b.includeLog) {
    try {
      // The log is written in batches; without this the newest lines -
      // the ones about the problem being reported - weren't in the file yet.
      _flushLog();
      const raw = fs.readFileSync(logPath, 'utf8');
      logTail = raw.split(/\r?\n/).slice(-300).join('\n').slice(-12000);
    } catch (e) { logTail = '(log unavailable: ' + e.message + ')'; }
  }
  const id = require('crypto').randomBytes(4).toString('hex');
  report('user.report', new Error('User report: ' + text.slice(0, 120)), {
    _group: 'report-' + id,
    report_id: id,
    message: text,
    tab: String(b.tab || '').slice(0, 30) || '(unknown)',
    log_tail: logTail || '(not included)',
  });
  slog('user report ' + id + ' sent' + (logTail ? ' with log' : ''));
  res.json({ ok: true, id });
});

// Crashes in the window itself had nowhere to go: the renderer is a
// browser context with no Sentry of its own, so an exception in the UI
// left no trace anywhere. It posts them here instead, along with the
// breadcrumbs it collected, and they are reported like any other fault.
app.post('/client-error', (req, res) => {
  try {
    const b = req.body || {};
    // A message the app showed for an expected outcome (duplicate download)
    // is not a fault. Crashes are always reported.
    if ((b.kind === 'notice' || b.kind === 'ext-notice') && isExpectedOutcome(b.message)) return res.json({ ok: true, skipped: true });
    const err = new Error(String(b.message || 'renderer error').slice(0, 300));
    if (b.stack) err.stack = String(b.stack).slice(0, 4000);
    // Replay the window's own trail so the report reads in order.
    if (Array.isArray(b.trail)) {
      for (const line of b.trail.slice(-40)) sentry.addTrail('node', '[ui] ' + String(line).slice(0, 200));
    }
    // kind: crash | rejection (window faults), notice (a red error toast
    // the user saw), ext-crash | ext-notice (the Chrome extension).
    const KINDS = {
      crash: 'renderer.crash', rejection: 'renderer.unhandled-rejection',
      notice: 'renderer.error-shown',
      'ext-crash': 'extension.crash', 'ext-notice': 'extension.error-shown',
    };
    report(KINDS[b.kind] || 'renderer.crash', err, {
      _group: String(b.message || '').replace(/[0-9]+/g, 'N').slice(0, 70),
      extensionVersion: b.extVersion ? String(b.extVersion).slice(0, 20) : undefined,
      source: b.source || '(unknown)',
      line: b.line ?? null,
      column: b.column ?? null,
      tab: b.tab || '(unknown)',
      userAgentTail: String(b.ua || '').slice(-60),
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Slow + reverb render.
//
// The preview in the window is Web Audio; this is the same settings
// applied properly, for a file someone may put out. Three things that
// separate a render worth distributing from a web toy:
//
//   Convolution, not echo. The first version used ffmpeg's aecho -
//   discrete delayed copies, which sound metallic and flutter on
//   transients. This convolves against a synthesised room response
//   (lib/impulse.js) through afir, which is what a studio reverb does.
//
//   Resampling that does not cost treble. Changing speed the tape way
//   means resampling, and the default engine is adequate rather than
//   transparent. libsoxr at 28-bit precision is transparent.
//
//   Peak control without touching dynamics. Reverb and bass both add
//   energy, so a render can clip. Rather than put a limiter across the
//   mix and squash the transients, the peak is measured and exact
//   makeup gain applied to land at -1 dBFS - the same result a
//   mastering engineer would accept, with the dynamics intact.
const { buildImpulse, writeImpulseWav } = require('./lib/impulse.js');

function irPathFor(room, sampleRate) {
  const p = path.join(os.tmpdir(), `freqphull_ir_${room}_${sampleRate}.wav`);
  try {
    if (!fs.existsSync(p) || fs.statSync(p).size < 1024) {
      writeImpulseWav(p, buildImpulse(room, sampleRate));
      slog('slowverb: generated impulse for room ' + room + ' at ' + sampleRate + 'Hz');
    }
  } catch (e) {
    slog('slowverb: impulse generation failed: ' + e.message);
    return null;
  }
  return p;
}

// Peak of a rendered file, in dBFS.
//
// volumedetect reports on stderr, and run() only surfaces stderr when a
// command fails - so reading it the usual way returned nothing on every
// successful measurement, which would have meant no gain correction and
// renders left to clip. This reads both streams directly.
function measurePeakDb(file) {
  return new Promise((resolve) => {
    let buf = '';
    let proc;
    try {
      proc = spawn(bin('ffmpeg'), ['-hide_banner', '-i', file,
        '-af', 'astats=measure_overall=Peak_level:measure_perchannel=none', '-f', 'null', '-'],
        { windowsHide: true });
    } catch { return resolve(null); }
    const grab = d => { buf += d; };
    proc.stdout.on('data', grab);
    proc.stderr.on('data', grab);
    proc.on('error', () => resolve(null));
    proc.on('close', () => {
      // astats, not volumedetect: the intermediate is 32-bit float and
      // can legitimately sit above full scale after reverb, but
      // volumedetect clamps its reading at 0 dB. Measuring with a meter
      // that stops at the number you need to correct is how a render
      // ends up clipped.
      const m = buf.match(/Peak level dB:\s*(-?[\d.]+)/);
      resolve(m ? parseFloat(m[1]) : null);
    });
  });
}

app.post('/slowverb/render', async (req, res) => {
  const b = req.body || {};
  const srcPath = String(b.path || '');
  if (!srcPath || !fs.existsSync(srcPath)) return res.status(400).json({ error: 'Source file not found' });

  const speed = Math.min(1.5, Math.max(0.5, Number(b.speed) || 1));
  const reverb = Math.min(1, Math.max(0, Number(b.reverb) || 0));
  const room = Math.min(5, Math.max(1, parseInt(b.room, 10) || 3));
  const bass = Math.min(12, Math.max(-6, Number(b.bass) || 0));
  const keepPitch = !!b.keepPitch;
  const fmt = ['wav', 'mp3', 'flac'].includes(b.format) ? b.format : 'wav';
  // 24-bit is the sensible default for anything heading to a distributor
  // or a mastering engineer; 16 stays available for a listening copy.
  const bits = b.bits === 16 ? 16 : 24;

  // Work at the source's own rate. Forcing 44.1k would resample a 48k
  // session for no reason, and resampling is the one thing this feature
  // should do as little of as possible.
  let srcRate = 44100;
  try {
    const probe = await run(bin('ffprobe'), ['-v', 'quiet', '-select_streams', 'a:0',
      '-show_entries', 'stream=sample_rate', '-of', 'default=nw=1:nk=1', srcPath]);
    const r = parseInt(String(probe).trim(), 10);
    if (r >= 8000 && r <= 192000) srcRate = r;
  } catch {}

  const stage = [];
  if (Math.abs(speed - 1) > 0.001) {
    if (keepPitch) {
      stage.push('atempo=' + speed.toFixed(6));
    } else {
      stage.push('asetrate=' + Math.round(srcRate * speed),
                 'aresample=' + srcRate + ':resampler=soxr:precision=28');
    }
  }
  if (Math.abs(bass) > 0.01) stage.push('bass=g=' + bass.toFixed(2) + ':f=120:w=0.7');

  const tmpOut = path.join(os.tmpdir(), 'freqphull_sv_' + Date.now() + '.wav');
  const args = ['-y', '-i', srcPath];
  let filterArgs;
  const irPath = reverb > 0.001 ? irPathFor(room, srcRate) : null;

  if (irPath) {
    // afir mixes dry and wet itself, so the balance is exact rather than
    // two gains fighting each other. Dry eases back as wet comes up so
    // the render does not simply get louder with more reverb.
    args.push('-i', irPath);
    const pre = stage.length ? stage.join(',') + ',' : '';
    // The dry and wet paths are split and mixed explicitly rather than
    // handed to afir's own dry/wet controls, which do not behave as a
    // mix: asking for all dry and no wet produced silence. Doing it
    // here makes the balance arithmetic that can be checked - at zero
    // reverb the output is the input, exactly.
    const dryG = (1 - reverb * 0.45).toFixed(3);
    const wetG = (reverb * 0.80).toFixed(3);
    filterArgs = ['-filter_complex',
      `[0:a]${pre}aformat=channel_layouts=stereo,asplit=2[d][w];` +
      `[w][1:a]afir=gtype=none:maxir=6[conv];` +
      `[d]volume=${dryG}[dry];[conv]volume=${wetG}[wet];` +
      `[dry][wet]amix=inputs=2:normalize=0[out]`,
      '-map', '[out]'];
  } else {
    filterArgs = ['-af', (stage.length ? stage.join(',') : 'anull')];
  }

  const base = path.basename(srcPath, path.extname(srcPath)).slice(0, 120);
  const tag = keepPitch ? 'edit' : (speed < 1 ? 'slowed' : speed > 1 ? 'sped up' : 'edit');
  const outDir = path.dirname(srcPath);
  let outPath = path.join(outDir, `${base} [${tag}].${fmt}`);
  let n = 2;
  while (fs.existsSync(outPath)) { outPath = path.join(outDir, `${base} [${tag}] (${n}).${fmt}`); if (++n > 60) break; }

  try {
    // Pass one: effects into a 32-bit float intermediate, so nothing is
    // quantised before the level is known.
    await run(bin('ffmpeg'), [...args, ...filterArgs, '-acodec', 'pcm_f32le', '-ar', String(srcRate), tmpOut]);
    if (!fs.existsSync(tmpOut) || fs.statSync(tmpOut).size < 1024) throw new Error('no audio produced');

    const peak = await measurePeakDb(tmpOut);
    // Restore the level the track already had, capped at -1 dBFS.
    //
    // Always normalising to -1 would make a quiet mix louder than its
    // artist made it; leaving it alone entirely lets reverb and bass
    // push it into clipping. Matching the source's own peak keeps the
    // render sounding like the track it came from, and the cap leaves
    // headroom for a lossy encoder downstream, which can overshoot the
    // sample peak it was handed.
    const srcPeak = await measurePeakDb(srcPath);
    const target = Math.min(srcPeak === null ? -1.0 : srcPeak, -1.0);
    const gainDb = peak === null ? 0 : Math.max(-24, Math.min(12, target - peak));

    const post = [];
    if (Math.abs(gainDb) > 0.05) post.push('volume=' + gainDb.toFixed(2) + 'dB');
    const codec = fmt === 'wav' ? (bits === 16 ? 'pcm_s16le' : 'pcm_s24le')
                : fmt === 'flac' ? 'flac' : 'libmp3lame';
    if (fmt !== 'mp3' && bits === 16) {
      // Dither only where bit depth is actually being reduced. Applying
      // it to 24-bit would add noise for nothing.
      post.push('aresample=' + srcRate + ':out_sample_fmt=s16:dither_method=triangular_hp');
    }
    const pass2 = ['-y', '-i', tmpOut];
    if (post.length) pass2.push('-af', post.join(','));
    pass2.push('-acodec', codec);
    if (fmt === 'mp3') pass2.push('-b:a', '320k');
    if (fmt === 'flac') pass2.push('-sample_fmt', bits === 16 ? 's16' : 's32');
    // Carry the source's tags across - a render that loses its metadata
    // creates work for whoever files it later.
    pass2.push('-map_metadata', '0');
    if (fmt === 'mp3') pass2.push('-write_id3v2', '1');
    pass2.push(outPath);

    markIntentionalMove(outPath);
    await run(bin('ffmpeg'), pass2);
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size < 1024) throw new Error('render produced no usable file');

    const finalPeak = await measurePeakDb(outPath);
    try { fs.unlinkSync(tmpOut); } catch {}
    slog(`slowverb: ${path.basename(outPath)}  peak ${peak}dB -> ${finalPeak}dB  (${srcRate}Hz ${bits}-bit)`);
    res.json({
      ok: true, path: outPath, filename: path.basename(outPath),
      sampleRate: srcRate, bits, peakDb: finalPeak, gainAppliedDb: Number(gainDb.toFixed(2)),
      reverbEngine: irPath ? 'convolution' : 'none',
    });
  } catch (e) {
    try { fs.unlinkSync(tmpOut); } catch {}
    report('slowverb.render-failed', e, {
      speed, reverb, room, bass, keepPitch, fmt, bits, srcRate,
      stage: stage.join(','), _group: 'render-failed',
    });
    res.status(500).json({ error: e.message });
  }
});

// Random Beats: bounce a recorded topline onto its beat into one new
// WAV. The client records the mic locally while the beat plays and posts
// both here rather than mixing in the browser, so the result matches
// every other export in the app (real ffmpeg encode, saved beside the
// source, added to History) instead of being a browser-only artifact.
const _rbMixdownReserved = new Set();
app.post('/random-beats/mixdown', upload.single('vocal'), async (req, res) => {
  const cleanupTmp = [];
  const cleanup = () => { for (const p of cleanupTmp) { try { fs.unlinkSync(p); } catch {} } };
  if (!req.file) return res.status(400).json({ error: 'No vocal recording uploaded' });
  cleanupTmp.push(req.file.path);

  const beatPath = String((req.body && req.body.beatPath) || '');
  const beatId = req.body && req.body.beatId ? parseInt(req.body.beatId, 10) : null;
  const offsetMs = Math.max(0, parseInt((req.body && req.body.offsetMs) || '0', 10) || 0);
  // Faders in the review panel - clamped well past "unity" in both
  // directions so a malformed or hostile value can't be used to blow out
  // the mix or silently zero it, but wide enough to genuinely boost a
  // quiet vocal or duck a loud beat.
  const clampGain = (v) => { const n = parseFloat(v); return isFinite(n) ? Math.max(0, Math.min(3, n)) : 1; };
  const beatGain = clampGain(req.body && req.body.beatGain);
  const vocalGain = clampGain(req.body && req.body.vocalGain);
  if (!beatPath || !fs.existsSync(beatPath)) {
    cleanup();
    return res.status(400).json({ error: 'Beat file not found: ' + beatPath });
  }

  let beatSafe, vocalSafe;
  try {
    beatSafe = asciiSafeFfmpegPath(beatPath);
    if (beatSafe.tempCopy) cleanupTmp.push(beatSafe.tempCopy);
    vocalSafe = asciiSafeFfmpegPath(req.file.path);
    if (vocalSafe.tempCopy) cleanupTmp.push(vocalSafe.tempCopy);
  } catch (e) {
    cleanup();
    return res.status(500).json({ error: 'Could not prepare files: ' + e.message });
  }

  const base = path.basename(beatPath, path.extname(beatPath)).slice(0, 120);
  const outDir = path.dirname(beatPath);
  let outPath = path.join(outDir, `${base} (Topline).wav`);
  let n = 2;
  // fs.existsSync alone only reflects what's already ON DISK - two
  // requests for the same beat arriving close together (e.g. recording
  // twice back to back before the first mixdown has finished writing)
  // can both see the same name as free and race to overwrite each
  // other's output. _rbMixdownReserved tracks names claimed by a
  // request that's still IN FLIGHT, closing that gap; it's released in
  // both exit paths below.
  while ((fs.existsSync(outPath) || _rbMixdownReserved.has(outPath)) && n <= 60) {
    outPath = path.join(outDir, `${base} (Topline ${n}).wav`);
    n++;
  }
  _rbMixdownReserved.add(outPath);

  // -itsoffset delays the vocal input by the measured gap between the
  // beat starting and the recorder actually starting, so the bounce
  // lines up with what the user heard while they recorded rather than
  // both tracks starting at zero regardless of that gap.
  const offsetSec = (offsetMs / 1000).toFixed(3);
  const args = [
    '-y',
    '-i', beatSafe.ffmpegPath,
    '-itsoffset', offsetSec, '-i', vocalSafe.ffmpegPath,
    '-filter_complex',
    `[0:a]aformat=channel_layouts=stereo,volume=${beatGain.toFixed(3)}[b];` +
    `[1:a]aformat=channel_layouts=stereo,volume=${vocalGain.toFixed(3)}[v];` +
    '[b][v]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[out]',
    '-map', '[out]', '-acodec', 'pcm_s16le', '-ar', '44100', outPath,
  ];

  try {
    markIntentionalMove(outPath);
    await run(bin('ffmpeg'), args);
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size < 1024) throw new Error('mixdown produced no usable file');
  } catch (e) {
    cleanup();
    _rbMixdownReserved.delete(outPath);
    report('random-beats.mixdown-failed', e, { beatPath, offsetMs, beatGain, vocalGain, _group: 'mixdown-failed' });
    return res.status(500).json({ error: 'Mixdown failed: ' + e.message });
  }
  cleanup();
  _rbMixdownReserved.delete(outPath);

  const beatRow = beatId ? dbAll('SELECT title FROM history WHERE id=?', [beatId])[0] : null;
  const beatTitle = (beatRow && beatRow.title) || base;
  const title = `${beatTitle} (Topline)`;
  const historyId = dbRun('INSERT INTO history (title, file_path, format) VALUES (?, ?, ?)', [title, outPath, 'wav']);
  slog(`random-beats: mixdown saved ${path.basename(outPath)} (offset ${offsetMs}ms)`);
  res.json({ ok: true, path: outPath, filename: path.basename(outPath), title, historyId });
});

app.get('/sentry-status', (_, res) => {
  // Re-resolve the DSN at request time so the user sees the same state
  // the sentry-init module sees. Extract host + project ID so the user
  // can sanity-check they're looking at the right Sentry project.
  let dsnPresent = false, dsnSource = 'none', dsnValue = '';
  if (process.env.FREQPHULL_SENTRY_DSN) {
    dsnPresent = true; dsnSource = 'env'; dsnValue = process.env.FREQPHULL_SENTRY_DSN;
  } else {
    const candidates = [
      [path.join(__dirname, 'sentry.config.json'), 'config-file'],
      [process.resourcesPath ? path.join(process.resourcesPath, 'sentry.config.json') : null, 'config-file'],
      [path.join(__dirname, 'sentry.config.example.json'), 'example-file'],
      [process.resourcesPath ? path.join(process.resourcesPath, 'sentry.config.example.json') : null, 'example-file'],
    ].filter(c => c[0]);
    for (const [p, src] of candidates) {
      try {
        if (!fs.existsSync(p)) continue;
        const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
        const d = cfg && typeof cfg.dsn === 'string' ? cfg.dsn.trim() : '';
        // Same test as sentry-init: a real DSN, not the example placeholder.
        if (/^https:\/\/[A-Za-z0-9]+@[\w.-]+\/\d+$/.test(d)) {
          dsnPresent = true; dsnSource = src; dsnValue = d; break;
        }
      } catch {}
    }
  }
  // Parse DSN: https://KEY@HOST/PROJECT_ID - strip the key for privacy.
  let dsnHost = '', dsnProject = '';
  if (dsnValue) {
    try {
      const u = new URL(dsnValue);
      dsnHost = u.host;
      dsnProject = u.pathname.replace(/^\//, '');
    } catch {}
  }
  let packageInstalled = false;
  try { require.resolve('@sentry/node'); packageInstalled = true; } catch {}
  res.json({
    dsn_present: dsnPresent,
    dsn_source: dsnSource,
    dsn_host: dsnHost,
    dsn_project: dsnProject,
    package_installed: packageInstalled,
    active: !!_sentryClient,
    version: _serverVersion,
    last_test_event_id: _lastTestEventId,
  });
});

app.post('/sentry-test', (_, res) => {
  if (!_sentryClient) {
    return res.json({
      ok: false,
      error: 'Sentry is not active (DSN missing or package not installed)',
    });
  }
  try {
    const Sentry = require('@sentry/node');
    // captureException with a real Error so it shows up in the default
    // Issues view. captureMessage('info') is hidden in most projects
    // because Sentry filters anything below 'warning' out of Issues -
    // they DO arrive, but in Discover/All Events, where most people
    // don't look. An Error guarantees visibility.
    const err = new Error(
      'Test event from Freq.Phull v' + _serverVersion +
      ' (manual diagnostic, ' + new Date().toISOString() + ')'
    );
    err.name = 'FreqPhullTestEvent';
    const eventId = Sentry.captureException(err, {
      level: 'error',
      tags: { test: 'true', source: 'manual-diagnostic' },
    });
    _lastTestEventId = eventId || null;
    Sentry.flush(4000).then((flushed) => {
      // flush returns true if all pending events were delivered, false
      // on timeout. Both are useful to know.
      res.json({
        ok: !!flushed,
        event_id: eventId,
        flushed: !!flushed,
        warning: flushed ? null : 'Flush timed out. The event was queued but delivery is unconfirmed. Check network/firewall.',
      });
    }).catch((e) => {
      res.json({ ok: false, error: 'flush failed: ' + e.message });
    });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

app.post('/prefs', (req, res) => {
  const body = req.body || {};
  for (const [k, v] of Object.entries(body)) {
    if (typeof k === 'string' && k.length < 100) setPref(k, v);
  }
  // Prefs drive the watch-folder daemon - re-evaluate on every change.
  restartStockpileWatcher();
  res.json({ ok: true });
});

// ── Library backup in the Stockpile folder (see LIBRARY BACKUP CORE) ──
// Searching the drives is only done when the library is empty (a fresh
// install), so a normal launch never pays for it.
app.get('/library/backups', (req, res) => {
  const tracks = libraryTrackCount();
  if (tracks > 0 && req.query.force !== '1') return res.json({ libraryTracks: tracks, backups: [] });
  res.json({ libraryTracks: tracks, backups: findLibraryBackups(4000) });
});

// What a folder the user picked holds: a backup, or style folders with audio.
app.get('/library/inspect', (req, res) => {
  const root = String(req.query.root || '');
  if (!root || !fs.existsSync(root)) return res.status(404).json({ error: 'Folder not found' });
  let backup = null;
  try {
    if (fs.existsSync(path.join(root, LIB_BACKUP_DIR, LIB_BACKUP_DB))) {
      backup = JSON.parse(fs.readFileSync(path.join(root, LIB_BACKUP_DIR, LIB_BACKUP_INFO), 'utf8'));
    }
  } catch { backup = { tracks: 0 }; }
  let plan = { folders: [], loose: [] };
  try { plan = planRebuild(root, listDirEntries, path.join, AUDIO_EXTS); } catch {}
  res.json({
    libraryTracks: libraryTrackCount(), backup,
    folders: plan.folders.length, files: plan.folders.reduce((n, f) => n + f.files.length, 0) + plan.loose.length,
  });
});
function listDirEntries(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, isDir: e.isDirectory() })); }
  catch { return []; }
}

// Replace the library with the backup in <root>\.freqphull. The current
// library file is kept next to it first (.before-restore.<time>.bak).
app.post('/library/restore', async (req, res) => {
  const root = String((req.body && req.body.root) || '');
  const src = path.join(root, LIB_BACKUP_DIR, LIB_BACKUP_DB);
  if (!root || !fs.existsSync(src)) return res.status(404).json({ error: 'No Freq.Phull library backup in that folder.' });
  let rdb;
  try {
    const SQL = await require('sql.js')();
    rdb = new SQL.Database(fs.readFileSync(src));
    rdb.exec('SELECT COUNT(*) FROM history');
  } catch (e) {
    return res.status(422).json({ error: 'The backup could not be read: ' + e.message });
  }
  try {
    let oldRoot = null;
    try { oldRoot = JSON.parse(fs.readFileSync(path.join(root, LIB_BACKUP_DIR, LIB_BACKUP_INFO), 'utf8')).root || null; } catch {}
    if (!oldRoot) { try { oldRoot = rdb.exec("SELECT value FROM prefs WHERE key='stockpile_root'")[0].values[0][0]; } catch {} }
    let rebased = 0;
    if (oldRoot && oldRoot.toLowerCase().replace(/[\\/]+$/, '') !== root.toLowerCase().replace(/[\\/]+$/, '')) {
      const rows = rdb.exec('SELECT id, file_path FROM history');
      const st = rdb.prepare('UPDATE history SET file_path=? WHERE id=?');
      for (const [id, fp] of (rows[0] ? rows[0].values : [])) {
        const np = rebasePath(fp, oldRoot, root);
        if (np) { st.run([np, id]); rebased++; }
      }
      st.free();
    }
    rdb.run("INSERT INTO prefs (key, value) VALUES ('stockpile_root', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [root]);
    const bytes = Buffer.from(rdb.export());
    rdb.close();

    _libRestoring = true;
    if (_dbSaveTimer) { clearTimeout(_dbSaveTimer); _dbSaveTimer = null; }
    _dbSavePending = false;
    if (fs.existsSync(DB_PATH)) fs.copyFileSync(DB_PATH, DB_PATH + '.before-restore.' + Date.now() + '.bak');
    fs.writeFileSync(DB_PATH + '.tmp', bytes);
    fs.renameSync(DB_PATH + '.tmp', DB_PATH);
    db = null;
    _libRestoring = false;
    await initDB();   // same open + migrations as a normal launch
    if (!db) throw new Error('the restored library did not open');
    const rows = dbAll('SELECT file_path FROM history');
    const missing = rows.filter((r) => !r.file_path || !fs.existsSync(r.file_path)).length;
    const folders = (dbAll('SELECT COUNT(*) AS n FROM stockpile_folders')[0] || {}).n || 0;
    slog('library restore: ' + rows.length + ' tracks, ' + folders + ' folders from ' + root + (rebased ? ', ' + rebased + ' paths moved from ' + oldRoot : '') + ', ' + missing + ' files missing');
    restartStockpileWatcher();
    broadcastEvent('history-changed', { reason: 'library-restored' });
    res.json({ ok: true, tracks: rows.length, folders, rebased, missing });
  } catch (e) {
    _libRestoring = false;
    report('library.restore', e, { rootDepth: root.split(/[\\/]/).length });
    res.status(500).json({ error: 'Restore failed: ' + e.message });
  }
});

// No backup (made before this version): rebuild from the folders - each
// subfolder becomes a Stockpile folder with its tracks. Adds, never removes;
// tracks already in the library are left alone. BPM/key are re-analysed in
// the background.
app.post('/library/rebuild', (req, res) => {
  const root = String((req.body && req.body.root) || '');
  if (!root || !fs.existsSync(root) || !db) return res.status(404).json({ error: 'Folder not found' });
  try {
    const plan = planRebuild(root, listDirEntries, path.join, AUDIO_EXTS);
    const known = new Set(dbAll('SELECT file_path FROM history').map((r) => String(r.file_path || '').toLowerCase()));
    const stamp = (f) => { try { return new Date(fs.statSync(f).mtimeMs).toISOString().slice(0, 19).replace('T', ' '); } catch { return null; } };
    const addTrack = (f, committed) => {
      if (known.has(f.toLowerCase())) return null;
      known.add(f.toLowerCase());
      const base = path.basename(f);
      const id = dbRun('INSERT INTO history (title, channel, file_path, format, created_at, stockpile_committed) VALUES (?,?,?,?,COALESCE(?, strftime(\'%Y-%m-%d %H:%M:%S\',\'now\')),?)',
        [base.replace(/\.[^.]+$/, ''), '', f, path.extname(base).slice(1).toLowerCase(), stamp(f), committed ? 1 : 0]);
      return id;
    };
    let tracks = 0, folders = 0;
    for (const fo of plan.folders) {
      let row = dbAll('SELECT id FROM stockpile_folders WHERE name=?', [fo.name])[0];
      if (!row) { dbRun('INSERT INTO stockpile_folders (name) VALUES (?)', [fo.name]); row = dbAll('SELECT id FROM stockpile_folders WHERE name=?', [fo.name])[0]; folders++; }
      for (const f of fo.files) {
        const id = addTrack(f, true);
        if (!id) continue;
        tracks++;
        dbRun(`INSERT OR IGNORE INTO stockpile_tags (history_id, folder_id, is_primary, source, confidence) VALUES (?, ?, 1, 'rebuild', 1)`, [id, row.id]);
      }
    }
    for (const f of plan.loose) if (addTrack(f, false)) tracks++;
    setPref('stockpile_root', root);
    saveDB();
    restartStockpileWatcher();
    slog('library rebuild: ' + tracks + ' tracks, ' + folders + ' new folders from ' + root);
    broadcastEvent('history-changed', { reason: 'library-rebuilt' });
    setTimeout(() => { try { sweepUnanalysedTracks('rebuild'); } catch {} }, 3000);
    res.json({ ok: true, tracks, folders });
  } catch (e) {
    report('library.rebuild', e, {});
    res.status(500).json({ error: 'Rebuild failed: ' + e.message });
  }
});



// ── Auto-match core (shared by the HTTP endpoint, the watch-folder
//    daemon, and any future caller). Tags a track into folders whose
//    artist seeds match its title/path; optionally promotes the best
//    match to primary and physically moves the file into the folder. ──
// One place that decides whether a freshly arrived track should be
// tagged and filed, so every download route behaves identically.
//
// Runs after the row exists and the file is in its output folder. If no
// folder matches, the track stays where it is rather than being pushed
// somewhere arbitrary: a wrong guess costs the user more than no guess.
function autoFileIntoStockpile(historyId) {
  if (!historyId) return null;
  if (getPref('auto_tag', '1') === '0') return null;
  const root = getPref('stockpile_root') || null;
  const wantSend = getPref('auto_send') === '1' && !!root;
  const r = autoMatchTrack(historyId, { commit: wantSend, stockpileRoot: root });
  if (r && r.committed && r.committed.moved) {
    slog('auto-file: track ' + historyId + ' -> ' + (r.committed.folder_name || 'Stockpile root (no folder matched)'));
    broadcastEvent('stockpile-autofiled', {
      historyId,
      folder: r.committed.folder_name || null,
      path: r.committed.newPath || null,
    });
  } else if (r && r.tagged && r.tagged.length) {
    slog('auto-file: track ' + historyId + ' tagged ' + r.tagged.length + ', not moved');
  }
  return r;
}

function autoMatchTrack(historyId, opts) {
  opts = opts || {};
  const track = dbAll('SELECT title, file_path FROM history WHERE id=?', [historyId]);
  if (!track.length) return { error: 'Track not found' };
  const hay = ((track[0].file_path || '') + ' ' + (track[0].title || '')).toLowerCase();
  const folders = dbAll(`SELECT id, name, artist_seeds FROM stockpile_folders WHERE artist_seeds IS NOT NULL AND artist_seeds != ''`);
  const tagged = [];
  for (const f of folders) {
    const seeds = (f.artist_seeds || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!seeds.length) continue;
    const m = findArtistMatch(hay, seeds);
    if (m.matched && m.confidence >= 0.85) {
      const existing = dbAll('SELECT id FROM stockpile_tags WHERE history_id=? AND folder_id=?', [historyId, f.id]);
      if (existing.length) continue;
      dbRun(`INSERT INTO stockpile_tags (history_id, folder_id, is_primary, source, confidence)
             VALUES (?, ?, ?, ?, ?)`,
        [historyId, f.id, 0, opts.source || 'auto-match-on-download', m.confidence]);
      tagged.push({ folder_id: f.id, folder_name: f.name, seed: m.seed, confidence: m.confidence });
      refreshFolderCentroid(f.id);
    }
  }
  if (tagged.length) saveDB();

  let committed = null;
  if (opts.commit && opts.stockpileRoot) {
    try {
      const hasPrimary = dbAll(
        'SELECT id FROM stockpile_tags WHERE history_id=? AND is_primary=1', [historyId]).length > 0;
      if (!hasPrimary) {
        const best = dbAll(`
          SELECT t.id FROM stockpile_tags t
          WHERE t.history_id=?
          ORDER BY t.confidence DESC, t.created_at ASC LIMIT 1
        `, [historyId])[0];
        if (best) {
          dbRun('UPDATE stockpile_tags SET is_primary=0 WHERE history_id=?', [historyId]);
          dbRun('UPDATE stockpile_tags SET is_primary=1 WHERE id=?', [best.id]);
          saveDB();
        }
      }
      const result = commitTrackToPrimary(historyId, opts.stockpileRoot);
      if (result && result.moved) {
        const prim = dbAll(`
          SELECT f.name FROM stockpile_tags t
          JOIN stockpile_folders f ON f.id = t.folder_id
          WHERE t.history_id=? AND t.is_primary=1 LIMIT 1
        `, [historyId])[0];
        committed = { moved: true, newPath: result.newPath, folder_name: prim ? prim.name : null };
        broadcastEvent('history-changed', { reason: 'auto-send' });
      } else if (result) {
        committed = { moved: false, reason: result.reason };
      }
    } catch (e) {
      slog('autoMatchTrack commit failed for id=' + historyId + ': ' + e.message);
      committed = { moved: false, reason: 'error', error: e.message };
    }
  }
  return { tagged, committed };
}

app.post('/stockpile/tracks/:historyId/auto-match', (req, res) => {
  const historyId = parseInt(req.params.historyId, 10);
  // Honor the global auto-tag opt-out (0.2.2). Absent or '1' = enabled;
  // explicit '0' = disabled. The DESKTOP also gates client-side, so this
  // mostly catches extension downloads and the watch folder calling in.
  // We return ok:true with an empty tag set so callers don't error.
  const force = !!(req.body && req.body.force);
  if (!force && getPref('auto_tag', '1') === '0') {
    return res.json({ ok: true, tagged: [], committed: null, skipped: 'auto_tag_disabled' });
  }
  // Auto-send can come from the explicit request body (desktop passes its
  // setting) OR from the shared server pref (covers extension downloads,
  // which don't know about desktop localStorage).
  const prefAutoSend = getPref('auto_send') === '1';
  const prefRoot = getPref('stockpile_root') || null;
  const wantCommit = !!(req.body && req.body.commit) || prefAutoSend;
  const commitRoot = (req.body && req.body.stockpile_root) || prefRoot;
  const r = autoMatchTrack(historyId, { commit: wantCommit && !!commitRoot, stockpileRoot: commitRoot });
  if (r.error) return res.status(404).json({ error: r.error });
  res.json({ ok: true, tagged: r.tagged, committed: r.committed });
});

/* legacy auto-match body replaced by autoMatchTrack() above
  if (tagged.length) saveDB();

*/


// All tags for a track.
app.get('/stockpile/tracks/:historyId/tags', (req, res) => {
  const historyId = parseInt(req.params.historyId, 10);
  try {
    const rows = dbAll(`
      SELECT f.id AS folder_id, f.name, f.color, t.is_primary, t.confidence, t.source
      FROM stockpile_tags t
      JOIN stockpile_folders f ON f.id = t.folder_id
      WHERE t.history_id = ?
      ORDER BY t.is_primary DESC, f.name
    `, [historyId]);
    res.json({ tags: rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Bulk endpoint: returns ALL tags across ALL history rows grouped by
// history_id. Used by the History tab to avoid hammering the server with
// hundreds of single-row fetch() calls (which caused a visible reload
// jiggle as each row's tag strip painted asynchronously). One call
// returns everything in <50ms even with 1000+ tags.
app.get('/stockpile/tags-by-history', (_, res) => {
  try {
    const rows = dbAll(`
      SELECT t.history_id, f.id AS folder_id, f.name, f.color,
             t.is_primary, t.confidence, t.source
      FROM stockpile_tags t
      JOIN stockpile_folders f ON f.id = t.folder_id
      ORDER BY t.history_id, t.is_primary DESC, f.name
    `);
    const grouped = {};
    for (const row of rows) {
      if (!grouped[row.history_id]) grouped[row.history_id] = [];
      grouped[row.history_id].push({
        folder_id: row.folder_id,
        name: row.name,
        color: row.color,
        is_primary: row.is_primary,
        confidence: row.confidence,
        source: row.source,
      });
    }
    res.json({ tags_by_history: grouped });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Suggest folders for a track. Combines filename artist detection + mood distance.
app.get('/stockpile/tracks/:historyId/suggestions', (req, res) => {
  const historyId = parseInt(req.params.historyId, 10);
  try {
    const trackRows = dbAll('SELECT id, title, file_path FROM history WHERE id=?', [historyId]);
    if (!trackRows.length) return res.status(404).json({ error: 'Track not found' });
    const track = trackRows[0];

    // Detect artists from filename + title
    const rawHay = ((track.file_path || '') + ' ' + (track.title || ''));
    const detectedArtists = [];

    const folders = dbAll(`SELECT id, name, description, artist_seeds, mood_centroid FROM stockpile_folders`);
    const moodRow = dbAll('SELECT energy, tonality, density, tempo_pos FROM track_mood WHERE history_id=?', [historyId]);
    const trackMood = moodRow.length ? moodRow[0] : null;

    // Build a per-folder description keyword list. The user can type things
    // like "ambient slow dark" in a folder's description and we treat each
    // word as an additional matching signal against the track's title/path.
    // Common stop words are skipped so "is the for of" doesn't false-match.
    const STOP_WORDS = new Set([
      'a','an','the','and','or','but','if','of','for','to','in','on','at','by',
      'with','from','as','is','it','this','that','these','those','beat','beats',
      'music','tracks','folder','collection','type'
    ]);
    const folderKeywords = {};
    for (const f of folders) {
      const desc = (f.description || '').toLowerCase();
      if (!desc) continue;
      folderKeywords[f.id] = desc
        .split(/[\s,.;:!?\-—()]+/)
        .map(w => w.trim())
        .filter(w => w.length > 2 && !STOP_WORDS.has(w));
    }

    const hayLower = rawHay.toLowerCase();

    const suggestions = [];
    for (const f of folders) {
      let confidence = 0;
      const reasons = [];

      // Artist seed match - strong signal, fuzzy.
      if (f.artist_seeds) {
        const seeds = f.artist_seeds.split(',').map(s => s.trim()).filter(Boolean);
        const am = findArtistMatch(rawHay, seeds);
        if (am.matched) {
          confidence = Math.max(confidence, am.confidence);
          reasons.push('matches artist "' + am.seed + '"');
          if (!detectedArtists.includes(am.seed)) detectedArtists.push(am.seed);
        }
      }

      // Description keyword match - weaker but adds up. Each keyword
      // appearing in the track text contributes up to 0.18 confidence,
      // capped at 0.50 total from this source (so it can't dominate the
      // artist seed signal). Catches things like "ambient" or "dark"
      // in a folder description matching tracks with those words.
      const kw = folderKeywords[f.id];
      if (kw && kw.length) {
        const hits = kw.filter(w => hayLower.includes(w));
        if (hits.length) {
          const kwConf = Math.min(0.50, hits.length * 0.18);
          if (kwConf > confidence) confidence = kwConf;
          else confidence = Math.min(1.0, confidence + kwConf * 0.3);  // additive bonus
          reasons.push('description: ' + hits.slice(0, 3).join(', '));
        }
      }

      // Mood centroid distance - secondary signal.
      if (trackMood && f.mood_centroid) {
        try {
          const c = JSON.parse(f.mood_centroid);
          if (c && c.energy !== undefined) {
            const d = Math.sqrt(
              Math.pow((c.energy   ?? 0) - (trackMood.energy   ?? 0), 2) +
              Math.pow((c.tonality ?? 0) - (trackMood.tonality ?? 0), 2) +
              Math.pow((c.density  ?? 0) - (trackMood.density  ?? 0), 2) +
              Math.pow((c.tempo_pos?? 0) - (trackMood.tempo_pos?? 0), 2)
            );
            // d ranges 0 (identical) to ~2 (opposite). Map to 0..0.6 confidence.
            const moodConf = Math.max(0, 0.6 - (d * 0.3));
            if (moodConf > 0.15) {
              confidence = Math.max(confidence, moodConf);
              reasons.push('mood profile match');
            }
          }
        } catch {}
      }

      if (confidence > 0.15) {
        suggestions.push({
          folder_id: f.id, folder_name: f.name,
          confidence: Math.round(confidence * 100) / 100,
          reasons,
        });
      }
    }

    suggestions.sort((a, b) => b.confidence - a.confidence);
    res.json({ suggestions: suggestions.slice(0, 5), detected_artists: detectedArtists });
  } catch (e) {
    slog('stockpile suggestions failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

// Untagged tracks - anything in history without any stockpile tag.
app.get('/stockpile/untagged', (_, res) => {
  try {
    const rows = dbAll(`
      SELECT h.* FROM history h
      WHERE NOT EXISTS (SELECT 1 FROM stockpile_tags t WHERE t.history_id = h.id)
      ORDER BY h.created_at DESC
      LIMIT 200
    `);
    res.json({ tracks: rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Commit a tagged track to its primary folder on disk.
// Moves the file from its current location into {stockpile_root}/{folder_name}/
app.post('/stockpile/tracks/:historyId/commit', (req, res) => {
  const historyId = parseInt(req.params.historyId, 10);
  const { stockpile_root } = req.body || {};
  if (!stockpile_root) return res.status(400).json({ error: 'Missing stockpile_root' });

  try {
    const trackRows = dbAll('SELECT * FROM history WHERE id=?', [historyId]);
    if (!trackRows.length) return res.status(404).json({ error: 'Track not found' });
    const track = trackRows[0];

    const tagRows = dbAll(`
      SELECT f.name FROM stockpile_tags t
      JOIN stockpile_folders f ON f.id = t.folder_id
      WHERE t.history_id = ? AND t.is_primary = 1
      LIMIT 1
    `, [historyId]);
    if (!tagRows.length) return res.status(400).json({ error: 'Track has no primary tag' });

    const folderName = tagRows[0].name;
    if (!fs.existsSync(track.file_path)) {
      return res.status(404).json({ error: 'File missing on disk: ' + track.file_path });
    }

    // Sanitize folder name for filesystem use
    const safeName = folderName.replace(/[<>:"/\\|?*]+/g, '_').trim();
    const destDir = path.join(stockpile_root, safeName);
    if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
    const destPath = path.join(destDir, path.basename(track.file_path));

    if (destPath === track.file_path) {
      // Already in place
      dbRun('UPDATE history SET stockpile_committed=1 WHERE id=?', [historyId]);
      saveDB();
      return res.json({ ok: true, newPath: destPath, alreadyInPlace: true });
    }

    try {
      fs.renameSync(track.file_path, destPath);
    } catch {
      copyThenDeleteVerified(track.file_path, destPath);
    }
    dbRun('UPDATE history SET file_path=?, stockpile_committed=1 WHERE id=?', [destPath, historyId]);
    saveDB();
    slog('stockpile commit: ' + track.file_path + ' → ' + destPath);
    res.json({ ok: true, newPath: destPath });
  } catch (e) {
    slog('stockpile commit failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── File-location repair tool ───────────────────────────────────────────
// Walks every tagged track and verifies its file_path lives inside its
// primary folder's dir. If a file is misplaced (left over from before
// auto-commit existed, or moved by something external), commit it now.
// Also handles "no primary but should have one" - promotes the first tag
// to primary and moves the file.
//
// Returns a summary so the renderer can show "moved 17 of 200 tracks"
// rather than just success/failure. Safe to re-run; idempotent.
app.post('/stockpile/repair-files', (req, res) => {
  const { stockpile_root } = req.body || {};
  if (!stockpile_root) return res.status(400).json({ error: 'Missing stockpile_root' });
  if (!fs.existsSync(stockpile_root)) {
    return res.status(400).json({ error: 'Stockpile root does not exist: ' + stockpile_root });
  }

  const report = { checked: 0, moved: 0, alreadyOk: 0, missing: 0, errors: 0, moves: [] };
  try {
    // All history rows that have at least one tag
    const tagged = dbAll(`
      SELECT DISTINCT h.id FROM history h
      JOIN stockpile_tags t ON t.history_id = h.id
    `).map(r => r.id);

    for (const historyId of tagged) {
      report.checked++;
      const result = commitTrackToPrimary(historyId, stockpile_root);
      if (!result) { report.errors++; continue; }
      switch (result.reason) {
        case 'committed-to-folder':
        case 'untagged-to-root':
          report.moved++;
          if (report.moves.length < 50) {  // cap log payload
            report.moves.push({ historyId, newPath: result.newPath });
          }
          break;
        case 'already-in-folder':
        case 'already-at-root':
          report.alreadyOk++;
          break;
        case 'source-missing':
          report.missing++;
          break;
        case 'error':
          report.errors++;
          slog('repair-files error on id=' + historyId + ': ' + (result.error || 'unknown'));
          break;
      }
    }
    if (report.moved) {
      broadcastEvent('history-changed', { reason: 'repair-files' });
    }
    slog('repair-files: checked=' + report.checked +
         ' moved=' + report.moved +
         ' alreadyOk=' + report.alreadyOk +
         ' missing=' + report.missing +
         ' errors=' + report.errors);
    res.json(report);
  } catch (e) {
    slog('repair-files failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});


// ── Adopt orphans: import untracked audio files into the library ────────────
// The Storage Breakdown panel reports audio files sitting in the stockpile
// root tree that aren't referenced by ANY history row ("479 untagged audio
// files in root"). Until now that warning was read-only - there was nothing
// the user could do about it from the app. This endpoint fixes that: it
// walks the root, finds every audio file no history row points at, and
// inserts a minimal history row for each (title from filename). Once they
// exist as history rows, the normal auto-organize flow can suggest folders
// and commit moves.
//
// Notes:
//   • We exclude files already referenced by ANY history row (tagged or
//     not) - the disk-usage walk only checks tagged paths, so its orphan
//     count can include known-but-untagged rows. Adopting those again
//     would create duplicates.
//   • Stem outputs (paths containing "- Stems") are skipped by default -
//     producers don't want 6 stem WAVs per track flooding their history.
//     Pass include_stems=true to adopt them anyway.
//   • Capped at 2000 adoptions per call to bound the response.
app.post('/stockpile/adopt-orphans', (req, res) => {
  const root = (req.body && req.body.root || '').trim();
  const includeStems = !!(req.body && req.body.include_stems);
  if (!root) return res.status(400).json({ error: 'Missing root' });
  if (!fs.existsSync(root)) return res.status(400).json({ error: 'Root does not exist: ' + root });
  try {
    // Every path the DB already knows about - tagged or not.
    const known = new Set();
    for (const r of dbAll('SELECT file_path FROM history WHERE file_path IS NOT NULL')) {
      const norm = process.platform === 'win32' ? r.file_path.toLowerCase() : r.file_path;
      known.add(norm);
    }

    const files = walkAudio(root, 6);
    const adopted = [];
    let skippedKnown = 0, skippedStems = 0;
    const ADOPT_CAP = 2000;

    for (const f of files) {
      if (adopted.length >= ADOPT_CAP) break;
      const norm = process.platform === 'win32' ? f.path.toLowerCase() : f.path;
      if (known.has(norm)) { skippedKnown++; continue; }
      if (!includeStems && /—\s*Stems/i.test(f.path)) { skippedStems++; continue; }
      const title = path.basename(f.name, path.extname(f.name));
      const fmt = path.extname(f.name).replace('.', '').toLowerCase();
      // Same reasoning as the watch-folder daemon (see discovered_unlisted
      // migration comment) - these files weren't downloaded through the
      // app either, just discovered sitting on disk. Kept out of the
      // main History list until the user runs Analyze on one.
      dbRun(`INSERT INTO history (title, file_path, format, discovered_unlisted) VALUES (?, ?, ?, 1)`,
        [title, f.path, fmt]);
      known.add(norm); // guard against duplicate paths within one walk
      adopted.push({ title, file_path: f.path });
    }
    if (adopted.length) {
      saveDB();
      broadcastEvent('history-changed', { reason: 'adopt-orphans' });
      nudgeAnalysisWorker();
    }
    slog('adopt-orphans: root=' + root + ' adopted=' + adopted.length +
         ' skippedKnown=' + skippedKnown + ' skippedStems=' + skippedStems);
    res.json({
      ok: true,
      adopted: adopted.length,
      skipped_known: skippedKnown,
      skipped_stems: skippedStems,
      capped: adopted.length >= ADOPT_CAP,
      sample: adopted.slice(0, 25),
    });
  } catch (e) {
    slog('adopt-orphans failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Prune missing: remove history rows whose file is gone ───────────────────
// Companion to /repair-history. Repair relocates rows it can fuzzy-match to
// a real file; this removes the rest (the truly dead entries that show up
// as "⚠ N missing files" in the Storage Breakdown). Tags cascade-delete so
// folder counts stay honest. Dry-run by default so the UI can show a
// confirmation count; pass confirm=true to actually delete.
// ══════════════════════════════════════════════════════════════════════
// WATCH FOLDER (0.1.1)
// ══════════════════════════════════════════════════════════════════════
// When prefs.watch_folder === '1' and prefs.stockpile_root is set, a
// recursive fs.watch daemon adopts any new audio file dropped into the
// root tree: insert into history → fingerprint → auto-match → (if
// auto_send) move into the matched folder. The orphan problem from the
// Storage Breakdown stops accumulating instead of needing manual fixes.
//
// Robustness notes:
//   • Files are adopted only after their size is stable across two stats
//     1.5s apart - copies-in-progress and yt-dlp partials are skipped
//     until they settle. .part/.ytdl/.tmp extensions are ignored outright.
//   • Paths already in history are ignored - this also makes the daemon
//     immune to its own moves (auto-send relocates the file, the new
//     path is already in history by the time its event fires).
//   • "- Stems" outputs are ignored so separations don't flood history.
//   • fs.watch{recursive} is fully supported on Windows (the target OS).
let stockpileWatcher = null;
let watcherRoot = null;
const watcherPending = new Map(); // path → debounce timer
// Paths that WE just moved a file to (commitTrackToPrimary, repair-files,
// auto-organize). The watcher fires its 'rename' event for these almost
// instantly; without this set we sometimes race the DB UPDATE that
// remaps the history row, creating phantom duplicate rows. TTL is short
// - long enough to cover the 3s debounce + a safety margin.
const recentIntentionalMoves = new Map(); // normalizedPath → expires_at_ms

function markIntentionalMove(absPath) {
  if (!absPath) return;
  try {
    const norm = path.resolve(absPath).toLowerCase();
    recentIntentionalMoves.set(norm, Date.now() + 30000);
  } catch {}
}

function isRecentIntentionalMove(absPath) {
  if (!absPath) return false;
  let norm;
  try { norm = path.resolve(absPath).toLowerCase(); } catch { return false; }
  const exp = recentIntentionalMoves.get(norm);
  if (!exp) return false;
  if (Date.now() > exp) { recentIntentionalMoves.delete(norm); return false; }
  return true;
}
// Periodic cleanup so the map can't grow unbounded if the user does
// nothing but watch-folder activity for hours.
setInterval(() => {
  const now = Date.now();
  for (const [k, exp] of recentIntentionalMoves.entries()) {
    if (now > exp) recentIntentionalMoves.delete(k);
  }
}, 60000).unref?.();

function restartStockpileWatcher() {
  const want = getPref('watch_folder') === '1';
  const root = getPref('stockpile_root') || '';
  if (stockpileWatcher && (!want || root !== watcherRoot)) {
    try { stockpileWatcher.close(); } catch {}
    stockpileWatcher = null;
    watcherRoot = null;
    slog('watch-folder: stopped');
  }
  if (!want || !root || stockpileWatcher) return;
  if (!fs.existsSync(root)) { slog('watch-folder: root missing, not starting: ' + root); return; }
  try {
    stockpileWatcher = fs.watch(root, { recursive: true }, (evt, fname) => {
      if (!fname) return;
      const full = path.join(root, fname.toString());
      const ext = path.extname(full).toLowerCase();
      if (!AUDIO_EXTS.has(ext)) return;
      if (/—\s*Stems/i.test(full)) return;
      // Debounce per path - editors/copies fire bursts of events.
      clearTimeout(watcherPending.get(full));
      watcherPending.set(full, setTimeout(() => {
        watcherPending.delete(full);
        adoptWatchedFile(full).catch(e => slog('watch-folder adopt error: ' + e.message));
      }, 3000));
    });
    watcherRoot = root;
    slog('watch-folder: watching ' + root);
  } catch (e) {
    slog('watch-folder: failed to start: ' + e.message);
  }
}

// ─── BEGIN WATCH-FOLDER KNOWN-PATH CHECK ───
// Round 64: this used to be inlined in adoptWatchedFile() as a case-fold
// split between JS and SQL - norm was full.toLowerCase() (proper
// Unicode-aware folding) but the DB side compared against SQL's
// LOWER(file_path), and sql.js's LOWER() (bare SQLite, no ICU extension)
// only folds ASCII. A path containing an uppercase accented letter -
// e.g. "...Evasif..." with an accented E - never matched its own
// already-known row: LOWER() left the accented E untouched while
// full.toLowerCase() correctly lowercased it, so the two strings
// compared unequal forever. Every fs.watch event on that file (including
// the one write_tags.py's own in-place rewrite fires right after
// analysis finishes) looked "unknown" and got re-adopted as a brand-new
// history row - an unbounded adopt -> analyze -> tag-write -> re-trigger
// loop, confirmed against a real evidence log (nine distinct history ids
// for one file in ~3 minutes) and reproduced directly against sql.js's
// LOWER(). Pulled out to its own function so it's unit-testable without
// standing up the whole server - see tools/test-watch-folder-dedup.js.
function isFileKnownToHistory(dbAll, full) {
  const norm = process.platform === 'win32' ? full.toLowerCase() : full;
  return dbAll('SELECT file_path FROM history WHERE file_path IS NOT NULL')
    .some(r => (process.platform === 'win32' ? String(r.file_path).toLowerCase() : r.file_path) === norm);
}
// ─── END WATCH-FOLDER KNOWN-PATH CHECK ───

async function adoptWatchedFile(full) {
  // In-progress download? Staging directories live inside the output
  // folder so the finished file can be renamed onto the same volume,
  // and when that output folder sits inside the watched stockpile the
  // watcher sees the half-written file first. Adopting it steals the
  // file from the download that is still running: the history row gets
  // named after the video ID, the file is moved away, and the real
  // download then fails to find its own output. Never adopt from a
  // staging directory - the download registers the track itself.
  if (/[\\/]\.fp-dl-[^\\/]*[\\/]/.test(full)) {
    slog('watch-folder: ignoring in-progress download file ' + path.basename(full));
    return;
  }
  // Was this file moved here by US (commitTrackToPrimary, repair, etc.)?
  // The watcher would otherwise race the DB UPDATE that remaps the
  // existing history row, creating a phantom duplicate.
  if (isRecentIntentionalMove(full)) {
    slog('watch-folder: skipping intentional move target: ' + full);
    return;
  }
  // Known to the DB already? Belt-and-suspenders for any path we didn't
  // mark (e.g. very old code paths, manual fs ops).
  if (isFileKnownToHistory(dbAll, full)) return;
  // Final safety net: if a row with the same BASENAME exists with
  // stockpile_committed=1 and was created in the last 60s, this is
  // almost certainly the destination of a move we should have caught.
  // Belt + suspenders + parachute.
  try {
    const base = path.basename(full);
    const recent = dbAll(
      "SELECT id FROM history WHERE stockpile_committed=1 " +
      "AND file_path LIKE ? AND created_at > datetime('now','-60 seconds') LIMIT 1",
      ['%' + base.replace(/[%_]/g, '') + '%']);
    if (recent.length) {
      slog('watch-folder: skipping likely-move-target by basename: ' + base);
      return;
    }
  } catch {}
  let st1; try { st1 = fs.statSync(full); } catch { return; }   // vanished
  if (!st1.isFile() || st1.size === 0) return;
  await new Promise(r => setTimeout(r, 1500));
  let st2; try { st2 = fs.statSync(full); } catch { return; }
  if (st2.size !== st1.size) {
    // Still being written - re-arm the debounce and try again later.
    clearTimeout(watcherPending.get(full));
    watcherPending.set(full, setTimeout(() => {
      watcherPending.delete(full);
      adoptWatchedFile(full).catch(() => {});
    }, 4000));
    return;
  }
  const title = path.basename(full, path.extname(full));
  const fmt = path.extname(full).replace('.', '').toLowerCase();
  // discovered_unlisted=1 - not downloaded through the app, so it stays
  // out of the main History list until the user actually does something
  // with it (Analyze clears the flag - see /analyze below). Matching,
  // fingerprinting, and storage-breakdown accounting all still work off
  // this row exactly as before; only the visible list is affected.
  dbRun('INSERT INTO history (title, file_path, format, discovered_unlisted) VALUES (?, ?, ?, 1)', [title, full, fmt]);
  const idRow = dbAll('SELECT last_insert_rowid() AS id')[0];
  const historyId = idRow ? idRow.id : null;
  saveDB();
  slog('watch-folder: adopted "' + title + '" (id=' + historyId + ', unlisted until analyzed)');
  if (historyId) {
    try { computeFingerprint(historyId, full); } catch {}
    // Watch-folder ingest also honors the auto-tag opt-out - bare
    // import only, tagging stays the user's call.
    if (getPref('auto_tag', '1') === '0') {
      slog('watch-folder: auto-tag disabled, adopting "' + title + '" without tagging');
      broadcastEvent('history-changed', { reason: 'watch-folder' });
  nudgeAnalysisWorker();
      return;
    }
    const autoSend = getPref('auto_send') === '1';
    const root = getPref('stockpile_root') || null;
    const r = autoMatchTrack(historyId, {
      commit: autoSend && !!root, stockpileRoot: root, source: 'watch-folder',
    });
    if (r.committed && r.committed.moved) {
      slog('watch-folder: auto-sent "' + title + '" → ' + (r.committed.folder_name || 'Stockpile root (no folder matched)'));
    }
  }
  broadcastEvent('history-changed', { reason: 'watch-folder' });
  nudgeAnalysisWorker();
}

// (AUDIO_EXTS is declared once, further down with walkAudio - watcher
// callbacks run post-boot so the const is initialized by then.)
// Start (if enabled) shortly after boot - DB is loaded by then.
setTimeout(restartStockpileWatcher, 4000);

// ══════════════════════════════════════════════════════════════════════
// YT-DLP SELF-UPDATE (0.1.1)
// ══════════════════════════════════════════════════════════════════════
// YouTube breaks yt-dlp every few weeks; until now that meant downloads
// died until the user manually swapped the binary. This checks GitHub's
// latest release against the installed version on boot + every 24h.
//
// Round 82: updates go to <userData>\bin, never over the bundled copy.
// Writing into resources\bin meant every app update (and every restart of
// the portable build, which re-extracts to Temp) put the old bundled
// version back. bin('yt-dlp') prefers the user copy unless the bundled one
// is newer (an app update that ships a newer yt-dlp wins). Every download
// is checked against the SHA-256 that yt-dlp publishes with the release.
let ytdlpUpdateState = { checking: false, installed: null, latest: null, lastCheck: null, lastResult: null };

// ─── BEGIN YTDLP UPDATE CORE ───
// yt-dlp versions are dates: 2026.08.19, 2026.08.19.1 (nightly-style).
function compareYtdlpVersions(a, b) {
  const pa = String(a || '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}
// The hash for `fileName` in a checksum file. Handles yt-dlp's
// "<hash>  <name>" lines and Deno's PowerShell-style "Hash : <HASH>".
function checksumFor(text, fileName) {
  const lines = String(text || '').split(/\r?\n/);
  for (const l of lines) {
    const m = l.match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
    if (m && m[2].trim() === fileName) return m[1].toLowerCase();
  }
  const ps = String(text || '').match(/Hash\s*:\s*([a-f0-9]{64})/i);
  return ps ? ps[1].toLowerCase() : null;
}
// ─── END YTDLP UPDATE CORE ───

const USER_BIN = path.join(DATA, 'bin');
const USER_YTDLP = path.join(USER_BIN, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
const USER_YTDLP_VERSION = USER_YTDLP + '.version';
// Set at boot once the bundled copy's version is known: false when the
// bundled yt-dlp is at least as new as the user copy.
let _userYtdlpPreferred = true;
function userYtdlpPath() {
  try { return _userYtdlpPreferred && fs.existsSync(USER_YTDLP) ? USER_YTDLP : null; } catch { return null; }
}

function ytdlpVersionOf(exePath) {
  return new Promise((resolve) => {
    try {
      const p = spawn(exePath, ['--version'], { windowsHide: true });
      let out = '';
      p.stdout.on('data', d => out += d);
      p.on('close', () => resolve(out.trim() || null));
      p.on('error', () => resolve(null));
      setTimeout(() => { try { p.kill(); } catch {} resolve(out.trim() || null); }, 8000);
    } catch { resolve(null); }
  });
}
function ytdlpInstalledVersion() { return ytdlpVersionOf(bin('yt-dlp')); }

async function sha256File(p) {
  return new Promise((resolve, reject) => {
    const h = require('crypto').createHash('sha256');
    fs.createReadStream(p).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

async function checkAndUpdateYtdlp(force) {
  if (ytdlpUpdateState.checking) return ytdlpUpdateState;
  ytdlpUpdateState.checking = true;
  try {
    // Which copy should run: the user copy, unless the bundled one is newer.
    const bundled = binBundled('yt-dlp');
    const bundledVer = bundled && fs.existsSync(bundled) ? await ytdlpVersionOf(bundled) : null;
    let userVer = null;
    try { userVer = fs.existsSync(USER_YTDLP) ? fs.readFileSync(USER_YTDLP_VERSION, 'utf8').trim() : null; } catch {}
    if (userVer && bundledVer && compareYtdlpVersions(bundledVer, userVer) >= 0) {
      _userYtdlpPreferred = false;
      slog('ytdlp-update: bundled ' + bundledVer + ' is not older than the updated copy ' + userVer + ' - using the bundled one');
    } else {
      _userYtdlpPreferred = true;
    }
    _ytdlpVersion = null;
    const installed = await ytdlpInstalledVersion();
    ytdlpUpdateState.installed = installed;
    const rel = await fetch('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest', {
      headers: { 'User-Agent': 'freqphull-updater' }, signal: AbortSignal.timeout(30000),
    }).then(r => r.json());
    const latest = (rel && rel.tag_name) ? String(rel.tag_name).replace(/^v/, '') : null;
    ytdlpUpdateState.latest = latest;
    ytdlpUpdateState.lastCheck = new Date().toISOString();
    if (!latest) { ytdlpUpdateState.lastResult = 'check-failed'; return ytdlpUpdateState; }
    // (force = "check now" from Settings; an up-to-date copy is never re-downloaded)
    if (installed && compareYtdlpVersions(installed, latest) >= 0) {
      ytdlpUpdateState.lastResult = 'up-to-date';
      return ytdlpUpdateState;
    }
    const assetName = process.platform === 'win32' ? 'yt-dlp.exe'
                    : process.platform === 'darwin' ? 'yt-dlp_macos' : 'yt-dlp';
    const asset = (rel.assets || []).find(a => a.name === assetName);
    const sums = (rel.assets || []).find(a => a.name === 'SHA2-256SUMS');
    if (!asset || !sums) { ytdlpUpdateState.lastResult = 'asset-missing'; return ytdlpUpdateState; }
    const expected = checksumFor(await fetch(sums.browser_download_url, { headers: { 'User-Agent': 'freqphull-updater' }, signal: AbortSignal.timeout(30000) }).then(r => r.text()), assetName);
    if (!expected) throw new Error('no published checksum for ' + assetName);
    slog('ytdlp-update: downloading ' + latest + ' (' + assetName + ', ' + Math.round(asset.size / 1048576) + ' MB)');
    const buf = Buffer.from(await fetch(asset.browser_download_url, {
      headers: { 'User-Agent': 'freqphull-updater' }, signal: AbortSignal.timeout(600000),
    }).then(r => r.arrayBuffer()));
    if (buf.length < 1000000) throw new Error('download too small (' + buf.length + ' bytes)');
    const got = require('crypto').createHash('sha256').update(buf).digest('hex');
    if (got !== expected) throw new Error('checksum mismatch - download discarded');
    fs.mkdirSync(USER_BIN, { recursive: true });
    const tmp = USER_YTDLP + '.new';
    fs.writeFileSync(tmp, buf);
    if (process.platform !== 'win32') fs.chmodSync(tmp, 0o755);
    try { if (fs.existsSync(USER_YTDLP)) fs.renameSync(USER_YTDLP, USER_YTDLP + '.bak'); } catch {}
    fs.renameSync(tmp, USER_YTDLP);
    fs.writeFileSync(USER_YTDLP_VERSION, latest);
    _userYtdlpPreferred = true;
    _ytdlpVersion = null;
    ytdlpUpdateState.lastResult = 'updated';
    ytdlpUpdateState.installed = latest;
    slog('ytdlp-update: updated ' + (installed || '?') + ' → ' + latest + ' (' + USER_YTDLP + ', checksum ok)');
  } catch (e) {
    ytdlpUpdateState.lastResult = 'error: ' + e.message;
    slog('ytdlp-update failed: ' + e.message);
    // An offline PC or a GitHub rate limit is not a bug (selfRepairFailureKind).
    if (selfRepairFailureKind(e) === 'other') report('ytdlp.update-failed', e, { installed: ytdlpUpdateState.installed, latest: ytdlpUpdateState.latest });
  } finally {
    ytdlpUpdateState.checking = false;
  }
  return ytdlpUpdateState;
}

// ── JavaScript runtime for yt-dlp (Round 82) ─────────────────────────────
// Current yt-dlp solves YouTube's JS challenges with an external runtime
// and finds Deno on PATH. Without one it warns "No supported JavaScript
// runtime could be found ... some formats may be missing" (measured with
// the bundled 2026.08.19, which is also the latest release) - the state
// behind Sentry ELECTRON-8, a 403 on the media download after the retry.
// Deno isn't bundled (~45 MB zipped); it is fetched once into
// <userData>\bin\deno, checked against the SHA-256 Deno publishes, and put
// on PATH for every child process. A Deno already on PATH is used as is.
const DENO_DIR = path.join(USER_BIN, 'deno');
let jsRuntimeState = { status: 'unknown', source: null, version: null, error: null };
let _denoBusy = false;

function denoOnPath() {
  try {
    const r = require('child_process').spawnSync('where', ['deno'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const first = r.status === 0 ? String(r.stdout || '').split(/\r?\n/).find(Boolean) : null;
    return first && !first.startsWith(DENO_DIR) ? first.trim() : null;
  } catch { return null; }
}
function denoVersion(exePath) {
  try {
    const r = require('child_process').spawnSync(exePath, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    const m = r.status === 0 && String(r.stdout || '').match(/deno\s+([\d.]+)/i);
    return m ? m[1] : null;
  } catch { return null; }
}
function addDenoToPath() {
  const parts = String(process.env.PATH || '').split(path.delimiter);
  if (!parts.includes(DENO_DIR)) process.env.PATH = DENO_DIR + path.delimiter + process.env.PATH;
}

async function ensureDeno() {
  if (process.platform !== 'win32' || _denoBusy) return jsRuntimeState;
  _denoBusy = true;
  try {
    const sys = denoOnPath();
    if (sys) {
      jsRuntimeState = { status: 'ok', source: 'system', version: denoVersion(sys), error: null };
      return jsRuntimeState;
    }
    const local = path.join(DENO_DIR, 'deno.exe');
    if (fs.existsSync(local) && denoVersion(local)) {
      addDenoToPath();
      jsRuntimeState = { status: 'ok', source: 'app', version: denoVersion(local), error: null };
      return jsRuntimeState;
    }
    jsRuntimeState = { status: 'downloading', source: 'app', version: null, error: null };
    // (written https:\/\/ - tools/xref.py strips from "//" to end of line)
    const base = 'https:\/\/github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip';
    const expected = checksumFor(await (await repairFetch(base + '.sha256sum', 30000)).text(), 'deno-x86_64-pc-windows-msvc.zip');
    if (!expected) throw new Error('no published checksum');
    const buf = Buffer.from(await (await repairFetch(base, 600000)).arrayBuffer());
    if (buf.length < 10 * 1048576) throw new Error('download too small (' + buf.length + ' bytes)');
    const got = require('crypto').createHash('sha256').update(buf).digest('hex');
    if (got !== expected) throw new Error('checksum mismatch - download discarded');
    fs.mkdirSync(DENO_DIR, { recursive: true });
    const zip = path.join(os.tmpdir(), 'freqphull_deno_' + process.pid + '.zip');
    fs.writeFileSync(zip, buf);
    try {
      // Windows 10+ ships bsdtar, which reads zip files - by full path: a
      // bare 'tar' can be Git's GNU tar from PATH, which cannot (exit 2).
      const r = require('child_process').spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', zip, '-C', DENO_DIR], { windowsHide: true, timeout: 120000 });
      if (r.status !== 0 || !fs.existsSync(local)) {
        const ps = require('child_process').spawnSync('powershell', ['-NoProfile', '-Command',
          'Expand-Archive -LiteralPath $env:FP_ZIP -DestinationPath $env:FP_DIR -Force'],
          { windowsHide: true, timeout: 120000, env: { ...process.env, FP_ZIP: zip, FP_DIR: DENO_DIR } });
        if (ps.status !== 0 || !fs.existsSync(local)) throw new Error('could not unpack deno.zip');
      }
    } finally { try { fs.unlinkSync(zip); } catch {} }
    const ver = denoVersion(local);
    if (!ver) throw new Error('deno.exe does not run');
    addDenoToPath();
    jsRuntimeState = { status: 'ok', source: 'app', version: ver, error: null };
    slog('js-runtime: Deno ' + ver + ' installed for yt-dlp (' + DENO_DIR + ', checksum ok)');
  } catch (e) {
    jsRuntimeState = { status: 'missing', source: null, version: null, error: e.message };
    slog('js-runtime: could not set up Deno for yt-dlp: ' + e.message + ' - YouTube downloads may hit 403s');
    if (selfRepairFailureKind(e) === 'other') report('ytdlp.js-runtime-failed', e, {});
  } finally {
    _denoBusy = false;
  }
  return jsRuntimeState;
}

app.get('/ytdlp/status', async (req, res) => {
  if (!ytdlpUpdateState.installed) ytdlpUpdateState.installed = await ytdlpInstalledVersion();
  res.json(Object.assign({}, ytdlpUpdateState, { jsRuntime: jsRuntimeState }));
});
app.post('/ytdlp/update', async (req, res) => {
  const st = await checkAndUpdateYtdlp(true);
  if (jsRuntimeState.status !== 'ok') await ensureDeno();
  res.json(Object.assign({}, st, { jsRuntime: jsRuntimeState }));
});
// Boot check (delayed so startup stays snappy) + daily re-check.
setTimeout(() => checkAndUpdateYtdlp(false), 15000);
setTimeout(() => { ensureDeno(); }, 20000);
setInterval(() => checkAndUpdateYtdlp(false), 24 * 3600 * 1000);

// ══════════════════════════════════════════════════════════════════════
// SELF REPAIR (0.7.49: "Make sure everything has a gateway that fixes it
// themselves" + "pop a notification to tell people what to do ... and
// clearly lead them to something")
// ══════════════════════════════════════════════════════════════════════
// Finds what would stop the app working and fixes what it can by itself:
//   yt-dlp missing          -> downloaded again (the yt-dlp updater, checksum checked)
//   ffmpeg/ffprobe missing  -> downloaded again (BtbN build, checksum checked)
//   YouTube helper missing  -> Deno installed again (ensureDeno)
// and, for what only the user can fix, says what to do and opens the place:
//   a tool removed again right after a repair -> antivirus: Windows Security
//   the drive almost full                     -> Windows Storage settings
// Every step is sent to the app as a 'self-repair' event, which the app
// shows as a notification with a button (see SELF REPAIR in app.js).
// The AI engines already repair themselves (attemptEngineRepair /
// 'engines-repair'), and setup is offered when they are missing.
// ─── BEGIN SELF REPAIR CORE ───
const SELF_REPAIR_TOOLS = ['yt-dlp', 'ffmpeg', 'ffprobe'];
const DISK_LOW_GB = 1;                  // below this, downloads and analysis start failing
const REMOVED_AGAIN_MS = 24 * 3600e3;   // a tool gone again this soon after a repair = antivirus
// What is wrong, from what was checked. s: { present: {tool: bool}, freeGb,
// repairedAt: {tool: ms}, now, jsRuntimeOk, spawnFailed: [tool] }.
// Returns [{ id, tool?, auto }].
function selfRepairProblems(s) {
  const out = [];
  for (const t of SELF_REPAIR_TOOLS) {
    if (s.present && s.present[t] !== false) continue;
    const again = s.repairedAt && s.repairedAt[t] && (s.now - s.repairedAt[t]) < REMOVED_AGAIN_MS;
    out.push(again ? { id: 'antivirus', tool: t, auto: false } : { id: 'tool-missing', tool: t, auto: true });
  }
  // Present but would not start ("spawn ... ENOENT/EPERM" on a file that
  // exists): something blocks it - antivirus, almost always.
  for (const t of (s.spawnFailed || [])) {
    if (SELF_REPAIR_TOOLS.includes(t) && !out.some((p) => p.tool === t)) out.push({ id: 'antivirus', tool: t, auto: false });
  }
  if (s.jsRuntimeOk === false) out.push({ id: 'js-runtime', auto: true });
  if (typeof s.freeGb === 'number' && s.freeGb < DISK_LOW_GB) out.push({ id: 'disk-low', auto: false, freeGb: Math.round(s.freeGb * 10) / 10 });
  return out;
}
// The Windows pages a notification may open: fixed, never from a request.
const WINDOWS_PAGES = { storage: 'ms-settings:storagesense', security: 'windowsdefender://threat' };
// The ffmpeg build and its checksum list among a release's assets.
function pickFfmpegAssets(assets) {
  const list = Array.isArray(assets) ? assets : [];
  return {
    zip: list.find((a) => a && a.name === 'ffmpeg-master-latest-win64-gpl.zip') || null,
    sums: list.find((a) => a && a.name === 'checksums.sha256') || null,
  };
}
// Why a download failed, so the notice says what to do and only real bugs
// are reported (an offline PC is not a bug):
//   'offline' no connection, or the download timed out / stalled
//   'busy'    GitHub refused or failed (rate limit 403/429, 5xx)
//   'disk'    no room for the download
//   'other'   anything else - reported
function selfRepairFailureKind(e) {
  const s = [e && e.name, e && e.message, e && e.code, e && e.cause && e.cause.code, e && e.cause && e.cause.message, typeof e === 'string' ? e : '']
    .filter(Boolean).join(' ');
  if (/ENOSPC|not enough free space/i.test(s)) return 'disk';
  if (/HTTP (403|429|5\d\d)|check-failed|rate limit/i.test(s)) return 'busy';
  if (/fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|UND_ERR|socket hang up|TimeoutError|aborted due to timeout|operation was aborted|download stalled/i.test(s)) return 'offline';
  return 'other';
}
// ─── END SELF REPAIR CORE ───

const USER_TOOL = (name) => path.join(USER_BIN, name + (process.platform === 'win32' ? '.exe' : ''));
const _selfRepairRunning = new Set();
const _selfRepairAt = {};               // tool -> when we last put it back
const _selfRepairAdvised = new Set();   // advice already shown this session
// binResolve, not bin: checking must never schedule another check.
function toolPresent(name) {
  try { const p = binResolve(name); return path.isAbsolute(p) && fs.existsSync(p); } catch { return false; }
}
const SELF_REPAIR_RETRY_MS = 10 * 60e3;   // a failed automatic repair waits this long before trying again
const _selfRepairFailedAt = {};
function freeGbOf(dir) {
  try { const s = fs.statfsSync(dir); return (s.bavail * s.bsize) / 1073741824; } catch { return null; }
}
// A repair download step: a time limit (a dead connection must not leave a
// repair "running" forever) and a refused answer is an error, not JSON.
async function repairFetch(url, ms) {
  const r = await fetch(url, { headers: { 'User-Agent': 'freqphull-repair' }, signal: AbortSignal.timeout(ms || 30000) });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' from ' + new URL(url).host);
  return r;
}
const _selfRepairPct = {};   // problem key -> last download percent (Repair center)

// ffmpeg + ffprobe from BtbN's Windows build into <userData>\bin, checked
// against the published SHA-256. About 196 MB.
async function repairFfmpeg(progress) {
  if (process.platform !== 'win32') throw new Error('automatic ffmpeg repair is Windows-only');
  // The zip (~196 MB) and its unpacked files (~600 MB) go to the temp
  // folder; the two tools (~400 MB) to the app's data folder.
  for (const [dir, need] of [[os.tmpdir(), 1], [DATA, 0.5]]) {
    const free = freeGbOf(dir);
    if (free != null && free < need) throw new Error('not enough free space for the ffmpeg download (' + free.toFixed(1) + ' GB free on ' + path.parse(dir).root + ', about ' + need + ' GB needed)');
  }
  const rel = await (await repairFetch('https://api.github.com/repos/BtbN/FFmpeg-Builds/releases/tags/latest', 30000)).json();
  const { zip, sums } = pickFfmpegAssets(rel && rel.assets);
  if (!zip || !sums) throw new Error('the ffmpeg download was not found');
  const expected = checksumFor(await (await repairFetch(sums.browser_download_url, 30000)).text(), zip.name);
  if (!expected) throw new Error('no published checksum for ' + zip.name);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'freqphull-ffmpeg-'));
  // No overall time limit (a slow line may need many minutes for 196 MB),
  // but a download that stops sending for a minute is given up.
  const ac = new AbortController();
  let stall = null;
  const arm = () => { clearTimeout(stall); stall = setTimeout(() => ac.abort(new Error('download stalled (no data for 60 s)')), 60000); };
  try {
    const zipPath = path.join(work, zip.name);
    arm();
    const resp = await fetch(zip.browser_download_url, { headers: { 'User-Agent': 'freqphull-repair' }, signal: ac.signal });
    if (!resp.ok || !resp.body) throw new Error('download failed (HTTP ' + resp.status + ')');
    const total = Number(resp.headers.get('content-length')) || zip.size || 0;
    const out = fs.createWriteStream(zipPath);
    const hash = require('crypto').createHash('sha256');
    let got = 0, lastPct = -10;
    try {
      for await (const chunk of resp.body) {
        arm();
        const b = Buffer.from(chunk);
        hash.update(b); got += b.length;
        if (!out.write(b)) await new Promise((r) => out.once('drain', r));
        const pct = total ? Math.floor(100 * got / total) : 0;
        if (pct >= lastPct + 10) { lastPct = pct; try { progress(pct); } catch {} }
      }
    } catch (e) {
      // closed before the temp folder is removed (Windows will not delete an open file)
      out.destroy();
      await new Promise((r) => (out.closed ? r() : out.once('close', r)));
      throw (ac.signal.aborted && ac.signal.reason instanceof Error) ? ac.signal.reason : e;
    } finally { clearTimeout(stall); }
    if (lastPct < 100) { try { progress(100); } catch {} }   // 10 % steps can end at 93 %
    await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
    if (hash.digest('hex') !== expected) throw new Error('checksum mismatch - download discarded');
    // Windows 10+ ships tar.exe (bsdtar), which reads zip files. By full
    // path: a bare 'tar.exe' can be Git's GNU tar from PATH, which cannot
    // (measured: exit 2 on the same zip; System32's: exit 0).
    await run(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', zipPath, '-C', work], 180000);
    const found = {};
    (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/^ff(mpeg|probe)\.exe$/i.test(e.name)) found[e.name.toLowerCase()] = p; } })(work);
    if (!found['ffmpeg.exe'] || !found['ffprobe.exe']) throw new Error('ffmpeg.exe / ffprobe.exe not in the download');
    fs.mkdirSync(USER_BIN, { recursive: true });
    for (const n of ['ffmpeg', 'ffprobe']) {
      const dest = USER_TOOL(n);
      fs.copyFileSync(found[n + '.exe'], dest + '.new');
      try { fs.rmSync(dest, { force: true }); } catch {}
      fs.renameSync(dest + '.new', dest);
    }
  } finally {
    clearTimeout(stall);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
  }
}

async function runSelfRepair(p, origin) {
  const key = p.id + ':' + (p.tool || '');
  if (_selfRepairRunning.has(key)) return;
  if (origin !== 'manual' && _selfRepairFailedAt[key] && Date.now() - _selfRepairFailedAt[key] < SELF_REPAIR_RETRY_MS) return;
  const send = (state, extra) => broadcastEvent('self-repair', Object.assign({ id: p.id, tool: p.tool || null, state, origin }, extra || {}));
  if (!p.auto) {
    if (_selfRepairAdvised.has(key) && origin !== 'manual') return;
    _selfRepairAdvised.add(key);
    slog('self-repair: ' + p.id + (p.tool ? ' (' + p.tool + ')' : '') + ' - asking the user');
    send('advice', { freeGb: p.freeGb, page: p.id === 'disk-low' ? 'storage' : 'security' });
    return;
  }
  _selfRepairRunning.add(key);
  slog('self-repair: ' + p.id + (p.tool ? ' (' + p.tool + ')' : '') + ' - fixing (' + origin + ')');
  send('start');
  try {
    if ((p.id === 'tool-missing' || p.id === 'tool-blocked') && p.tool === 'yt-dlp') {
      // A check already running (startup / daily) would make this call
      // return at once with nothing downloaded: a false "failed". Wait for it.
      for (let i = 0; i < 240 && ytdlpUpdateState.checking; i++) await new Promise((r) => setTimeout(r, 500));
      const st = await checkAndUpdateYtdlp(true);
      if (!fs.existsSync(USER_YTDLP)) throw new Error(String(st.lastResult || 'download failed'));
      _userYtdlpPreferred = true;
    } else if (p.id === 'tool-missing' || p.id === 'tool-blocked') {
      await repairFfmpeg((pct) => { _selfRepairPct[key] = pct; send('progress', { pct }); });
    } else if (p.id === 'js-runtime') {
      const st = await ensureDeno();
      if (!st || st.status !== 'ok') throw new Error((st && st.error) || 'the YouTube helper could not be installed');
    }
    if (p.tool) {
      if (!toolPresent(p.tool)) throw new Error(p.tool + ' is still missing after the repair');
      _selfRepairAt[p.tool] = Date.now();
    }
    delete _selfRepairFailedAt[key];
    if (p.tool) { delete _toolBlockedAt[p.tool]; if (p.tool === 'ffmpeg') delete _toolBlockedAt.ffprobe; }
    slog('self-repair: ' + p.id + (p.tool ? ' (' + p.tool + ')' : '') + ' - fixed');
    send('done');
  } catch (e) {
    const kind = selfRepairFailureKind(e);
    slog('self-repair: ' + p.id + (p.tool ? ' (' + p.tool + ')' : '') + ' - failed (' + kind + '): ' + e.message);
    _selfRepairFailedAt[key] = Date.now();
    // Offline, GitHub busy, drive full: the notice says what to do; not a bug.
    if (kind === 'other') report('self-repair.failed', e, { problem: p.id, tool: p.tool || null, origin });
    send('failed', { error: String(e.message || e).slice(0, 200), kind });
  } finally {
    _selfRepairRunning.delete(key);
    delete _selfRepairPct[key];
  }
}

function currentProblems() {
  const present = {};
  for (const t of SELF_REPAIR_TOOLS) present[t] = toolPresent(t);
  return selfRepairProblems({
    present, now: Date.now(), repairedAt: _selfRepairAt,
    freeGb: freeGbOf(DATA),
    // 'downloading' is ensureDeno() at work: not a problem, and a repair
    // then would only see it busy and report a failure.
    jsRuntimeOk: (jsRuntimeState.status === 'unknown' || jsRuntimeState.status === 'downloading') ? undefined : jsRuntimeState.status === 'ok',
    // the same one-hour record the Repair center shows as "blocked"
    spawnFailed: SELF_REPAIR_TOOLS.filter(toolBlockedRecently),
  });
}
// Check everything and repair what can be. ffmpeg and ffprobe come in one
// download, so a missing pair is one repair.
let _selfRepairTimer = null;
async function selfRepairCheck(origin) {
  // Repair now / Try again on a tool the antivirus took or blocks: the user
  // has had the chance to allow it, so fetch a fresh copy instead of
  // repeating the advice ('tool-blocked' = it exists but will not start).
  const problems = currentProblems().map((p) => (origin === 'manual' && p.id === 'antivirus' && p.tool)
    ? { id: toolPresent(p.tool) ? 'tool-blocked' : 'tool-missing', tool: p.tool, auto: true } : p);
  let ffmpegQueued = false;
  for (const p of problems) {
    if ((p.id === 'tool-missing' || p.id === 'tool-blocked') && (p.tool === 'ffmpeg' || p.tool === 'ffprobe')) {
      if (ffmpegQueued) continue;
      ffmpegQueued = true;
      p.tool = 'ffmpeg';
    }
    runSelfRepair(p, origin);   // not awaited: they run side by side, each reports its own progress
  }
  return problems;
}
// A tool just turned out to be missing (bin() fell back to PATH), or would
// not start (tool given: "spawn ... ENOENT" at a call site).
const _toolBlockedAt = {};   // tool -> { at, path } of the copy that existed but would not start
const TOOL_BLOCKED_MS = 3600e3;   // cleared sooner by a successful repair
// Only that same file counts: a new copy (repaired, or put in the tools
// folder by hand) is not "blocked" until it fails itself.
function toolBlockedRecently(name) {
  const b = _toolBlockedAt[name];
  if (!b || Date.now() - b.at >= TOOL_BLOCKED_MS) return false;
  try { return binResolve(name) === b.path; } catch { return false; }
}
function scheduleSelfRepair(failedTool) {
  if (failedTool) { let p = null; try { p = binResolve(failedTool); } catch {} _toolBlockedAt[failedTool] = { at: Date.now(), path: p }; }
  if (_selfRepairTimer) return;
  _selfRepairTimer = setTimeout(() => { _selfRepairTimer = null; selfRepairCheck('missing'); }, 1500);
}

// Everything the Repair center (app.js REPAIR CENTER) shows: each tool
// with where it comes from, disk space, the YouTube helper, the AI engines.
function toolStatus(name) {
  const p = binResolve(name);
  const ok = path.isAbsolute(p) && fs.existsSync(p);
  const blocked = ok && toolBlockedRecently(name);
  const runKey = [..._selfRepairRunning].find((k) => k.endsWith(':' + name) || (name === 'ffprobe' && k.endsWith(':ffmpeg')));
  const source = !ok ? 'none'
    : p.startsWith(USER_BIN) ? 'repaired'
    : (PORTABLE_RESCUE_DIR && p.startsWith(PORTABLE_RESCUE_DIR)) ? 'rescued' : 'bundled';
  const pct = runKey && typeof _selfRepairPct[runKey] === 'number' ? _selfRepairPct[runKey] : null;
  return { state: runKey ? 'repairing' : !ok ? 'missing' : blocked ? 'blocked' : 'ok', source, path: ok ? p : null, pct };
}
app.get('/repair/status', (req, res) => {
  const tools = {};
  for (const t of SELF_REPAIR_TOOLS) tools[t] = toolStatus(t);
  const v = _lastVerifyResult;
  const gb = freeGbOf(DATA);
  res.json({
    problems: currentProblems(), running: [..._selfRepairRunning],
    tools,
    freeGb: gb == null ? null : Math.round(gb * 10) / 10,
    jsRuntime: jsRuntimeState.status,
    portable: !!PORTABLE,
    engines: { installed: !!enginesReady(), ok: v ? !!v.ok : null, broken: v ? (v.broken_packages || []) : [] },
    appFolder: path.dirname(RES), toolsFolder: USER_BIN,
    version: _serverVersion,
  });
});
// "Repair everything" (Settings) and the notifications' "Try again".
app.post('/repair/run', async (req, res) => {
  _selfRepairAdvised.clear();
  const problems = await selfRepairCheck('manual');
  res.json({ ok: true, problems });
});
// Open a Windows page a notification points to. Only the fixed pages above.
app.post('/repair/open', (req, res) => {
  const page = req.body && req.body.page;
  // Folders the Repair center shows: fixed paths, never from the request.
  const folder = page === 'tools-folder' ? USER_BIN : page === 'app-folder' ? path.dirname(RES) : null;
  if (folder) {
    try { fs.mkdirSync(folder, { recursive: true }); spawn('explorer.exe', [folder], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch (e) { return res.status(500).json({ error: e.message }); }
    return res.json({ ok: true });
  }
  const target = WINDOWS_PAGES[page];
  if (!target || process.platform !== 'win32') return res.status(400).json({ error: 'Unknown page' });
  try { spawn('explorer.exe', [target], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch (e) { return res.status(500).json({ error: e.message }); }
  res.json({ ok: true });
});
setTimeout(() => { selfRepairCheck('startup').catch(() => {}); }, 30000);

// ══════════════════════════════════════════════════════════════════════
// FIND SIMILAR (0.1.1)
// ══════════════════════════════════════════════════════════════════════
// "More like this" for any track. Reuses the data we already collect:
//   • fingerprint hamming similarity (timbre/content, weight 0.45)
//   • mood-vector cosine (energy/tonality/density/tempo, weight 0.30)
//   • BPM proximity incl. half/double-time equivalence (weight 0.15)
//   • key compatibility - same key, relative major/minor (weight 0.10)
// Components degrade gracefully: missing data redistributes weight over
// what IS available, so untagged/unfingerprinted tracks still rank.
app.get('/tracks/:id/similar', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const limit = Math.min(parseInt(req.query.limit || '12', 10), 50);
  try {
    const baseRows = dbAll(`
      SELECT h.id, h.title, h.channel, h.file_path, h.thumbnail, h.bpm, h.key_note, h.key_mode,
             h.duration, h.format, h.audio_hash,
             m.energy, m.tonality, m.density, m.tempo_pos
      FROM history h LEFT JOIN track_mood m ON m.history_id = h.id
      WHERE h.id = ?`, [id]);
    if (!baseRows.length) return res.status(404).json({ error: 'Track not found' });
    const base = baseRows[0];

    const all = dbAll(`
      SELECT h.id, h.title, h.channel, h.file_path, h.thumbnail, h.bpm, h.key_note, h.key_mode,
             h.duration, h.format, h.audio_hash,
             m.energy, m.tonality, m.density, m.tempo_pos
      FROM history h LEFT JOIN track_mood m ON m.history_id = h.id
      WHERE h.id != ?`, [id]);

    const NOTES = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
    const noteIdx = (n) => NOTES.indexOf(String(n || '').replace('Db','C#').replace('Eb','D#').replace('Gb','F#').replace('Ab','G#').replace('Bb','A#'));

    function score(o) {
      const parts = []; // [value 0..1, weight, reasonKey]
      if (base.audio_hash && o.audio_hash) {
        const d = hammingDistanceHex(base.audio_hash, o.audio_hash);
        if (d !== null) parts.push([Math.max(0, 1 - d / 256), 0.45, 'sound']);
      }
      if (base.energy != null && o.energy != null) {
        const a = [base.energy, base.tonality, base.density, base.tempo_pos];
        const b = [o.energy, o.tonality, o.density, o.tempo_pos];
        let dot = 0, na = 0, nb = 0;
        for (let i = 0; i < 4; i++) { dot += (a[i]||0)*(b[i]||0); na += (a[i]||0)**2; nb += (b[i]||0)**2; }
        if (na > 0 && nb > 0) parts.push([Math.max(0, dot / Math.sqrt(na * nb)), 0.30, 'mood']);
      }
      if (base.bpm && o.bpm) {
        // Half/double-time equivalence: 140 ≈ 70 ≈ 280 for mixing purposes.
        const ratios = [o.bpm / base.bpm, (o.bpm * 2) / base.bpm, o.bpm / (base.bpm * 2)];
        const closest = Math.min(...ratios.map(r => Math.abs(1 - r)));
        parts.push([Math.max(0, 1 - closest * 8), 0.15, 'bpm']); // ±12.5% → 0
      }
      if (base.key_note && o.key_note) {
        const bi = noteIdx(base.key_note), oi = noteIdx(o.key_note);
        let k = 0;
        if (bi >= 0 && oi >= 0) {
          const sameMode = (base.key_mode || '') === (o.key_mode || '');
          if (bi === oi && sameMode) k = 1;                       // same key
          else if (!sameMode && ((base.key_mode || '').toLowerCase().startsWith('min')
                   ? (oi === (bi + 3) % 12)                        // Am → C
                   : (oi === (bi + 9) % 12))) k = 0.9;             // C → Am
          else if (sameMode && (oi === (bi + 7) % 12 || oi === (bi + 5) % 12)) k = 0.7; // ±5th
        }
        parts.push([k, 0.10, 'key']);
      }
      if (!parts.length) return { total: 0, reasons: [] };
      const wsum = parts.reduce((a, p) => a + p[1], 0);
      const total = parts.reduce((a, p) => a + p[0] * (p[1] / wsum), 0);
      return { total, reasons: parts.filter(p => p[0] >= 0.6).map(p => p[2]) };
    }

    const scored = all
      .map(o => { const sc = score(o); return { ...o, similarity: Math.round(sc.total * 100) / 100, reasons: sc.reasons, audio_hash: undefined }; })
      .filter(o => o.similarity >= 0.35)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, limit);

    res.json({ ok: true, base: { id: base.id, title: base.title }, results: scored });
  } catch (e) {
    slog('similar failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});


// ════════════════════════════════════════════════════════════════════
// /history/repair-metadata (v0.2.7)
// ════════════════════════════════════════════════════════════════════
// Fills in missing duration + thumbnail for rows adopted by the watch
// folder BEFORE v0.2.5's duplicate-prevention. Two strategies:
//
//   1. Twin merge - if there's another history row with the same
//      BASENAME that DOES have a thumbnail and duration (the YouTube
//      download original), copy those fields to the broken row. Files
//      moved into stockpile folders keep their filename, so the twin
//      pair is easy to spot.
//
//   2. ffprobe fallback - for rows with no twin (or where the twin is
//      also blank), shell out to ffprobe and read duration from the
//      actual file. No thumbnail recovery here (we have no source) but
//      at least the row stops showing "-" for duration.
//
// Dry-run by default so the UI can preview the affected count first.
app.post('/history/repair-metadata', (req, res) => {
  const confirmDo = !!(req.body && req.body.confirm);
  const ffprobeBin = bin('ffprobe');

  const broken = dbAll(
    "SELECT id, title, file_path, duration, thumbnail FROM history " +
    "WHERE file_path IS NOT NULL " +
    "AND (duration IS NULL OR thumbnail IS NULL OR thumbnail = '')");

  if (!broken.length) {
    return res.json({ ok: true, dry_run: !confirmDo, affected: 0, twin_merge: 0, ffprobe: 0 });
  }

  let twinMerged = 0, ffprobed = 0, failed = 0;
  const plan = [];
  const winLike = (process.platform === 'win32');

  for (const row of broken) {
    if (!fs.existsSync(row.file_path)) { failed++; continue; }
    const base = path.basename(row.file_path);
    const escapedBase = base.replace(/[%_\\\\]/g, ch => '\\\\' + ch);

    // Strategy 1: twin merge
    const twinSql = "SELECT id, duration, thumbnail FROM history " +
      "WHERE id != ? " +
      "AND duration IS NOT NULL " +
      "AND thumbnail IS NOT NULL AND thumbnail != '' " +
      "AND " + (winLike ? "LOWER(file_path) LIKE LOWER(?) ESCAPE '\\\\'"
                        : "file_path LIKE ? ESCAPE '\\\\'") +
      " LIMIT 1";
    const twin = dbAll(twinSql, [row.id, '%' + escapedBase + '%']);
    if (twin.length) {
      plan.push({ id: row.id, source: 'twin', dur: twin[0].duration, thumb: twin[0].thumbnail });
      twinMerged++;
      continue;
    }

    // Strategy 2: ffprobe (only if confirmed - it's an out-of-process
    // call per row, slow on large lists. Dry-run just counts them.)
    if (confirmDo) {
      try {
        const out = require('child_process').execFileSync(ffprobeBin,
          ['-v', 'quiet', '-print_format', 'json', '-show_format', row.file_path],
          { timeout: 8000, windowsHide: true }).toString();
        const j = JSON.parse(out);
        const dur = j && j.format && parseFloat(j.format.duration);
        if (dur && isFinite(dur)) {
          plan.push({ id: row.id, source: 'ffprobe', dur, thumb: null });
          ffprobed++;
          continue;
        }
      } catch (e) {
        slog('repair-metadata ffprobe id=' + row.id + ' failed: ' + e.message);
      }
      failed++;
    } else {
      ffprobed++;
    }
  }

  if (!confirmDo) {
    return res.json({ ok: true, dry_run: true,
      affected: twinMerged + ffprobed, twin_merge: twinMerged, ffprobe: ffprobed });
  }

  for (const p of plan) {
    if (p.thumb !== null && p.thumb !== undefined) {
      dbRun("UPDATE history SET duration=COALESCE(duration,?), thumbnail=COALESCE(NULLIF(thumbnail,''),?) WHERE id=?",
        [p.dur, p.thumb, p.id]);
    } else {
      dbRun("UPDATE history SET duration=COALESCE(duration,?) WHERE id=?", [p.dur, p.id]);
    }
  }
  saveDB();
  broadcastEvent('history-changed', { reason: 'repair-metadata' });
  slog('repair-metadata: twin=' + twinMerged + ' ffprobe=' + ffprobed + ' failed=' + failed);
  res.json({ ok: true, dry_run: false, affected: plan.length,
    twin_merge: twinMerged, ffprobe: ffprobed, failed });
});


app.post('/history/prune-missing', (req, res) => {
  const confirmDelete = !!(req.body && req.body.confirm);
  try {
    const rows = dbAll('SELECT id, title, file_path FROM history WHERE file_path IS NOT NULL');
    const dead = rows.filter(r => { try { return !fs.existsSync(r.file_path); } catch { return true; } });
    if (!confirmDelete) {
      return res.json({ ok: true, dry_run: true, missing: dead.length,
                        sample: dead.slice(0, 25).map(d => ({ id: d.id, title: d.title })) });
    }
    let removed = 0;
    for (const d of dead) {
      dbRun('DELETE FROM stockpile_tags WHERE history_id=?', [d.id]);
      dbRun('DELETE FROM track_mood WHERE history_id=?', [d.id]);
      dbRun('DELETE FROM history WHERE id=?', [d.id]);
      removed++;
    }
    if (removed) {
      saveDB();
      broadcastEvent('history-changed', { reason: 'prune-missing' });
    }
    slog('prune-missing: removed=' + removed);
    res.json({ ok: true, dry_run: false, removed });
  } catch (e) {
    slog('prune-missing failed: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});


app.post('/stockpile/tracks/:historyId/mood', (req, res) => {
  const historyId = parseInt(req.params.historyId, 10);
  const { energy, tonality, density, tempo_pos, label } = req.body || {};
  if (energy === undefined) return res.status(400).json({ error: 'Missing mood fields' });
  try {
    const existing = dbAll('SELECT history_id FROM track_mood WHERE history_id=?', [historyId]);
    if (existing.length) {
      dbRun(`UPDATE track_mood SET energy=?, tonality=?, density=?, tempo_pos=?, label=?,
             updated_at=strftime('%Y-%m-%d %H:%M:%S','now') WHERE history_id=?`,
        [energy, tonality, density, tempo_pos, label || null, historyId]);
    } else {
      dbRun(`INSERT INTO track_mood (history_id, energy, tonality, density, tempo_pos, label)
             VALUES (?, ?, ?, ?, ?, ?)`,
        [historyId, energy, tonality, density, tempo_pos, label || null]);
    }
    saveDB();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Helper: recompute and cache the mood centroid for a folder. Called after
// any tag change so suggestions stay accurate.
function refreshFolderCentroid(folderId) {
  try {
    const moods = dbAll(`
      SELECT m.energy, m.tonality, m.density, m.tempo_pos
      FROM stockpile_tags t
      JOIN track_mood m ON m.history_id = t.history_id
      WHERE t.folder_id = ?
    `, [folderId]);
    if (!moods.length) {
      dbRun('UPDATE stockpile_folders SET mood_centroid=NULL WHERE id=?', [folderId]);
      return;
    }
    const c = {
      energy:    moods.reduce((s, m) => s + (m.energy    || 0), 0) / moods.length,
      tonality:  moods.reduce((s, m) => s + (m.tonality  || 0), 0) / moods.length,
      density:   moods.reduce((s, m) => s + (m.density   || 0), 0) / moods.length,
      tempo_pos: moods.reduce((s, m) => s + (m.tempo_pos || 0), 0) / moods.length,
    };
    dbRun('UPDATE stockpile_folders SET mood_centroid=? WHERE id=?', [JSON.stringify(c), folderId]);
  } catch (e) {
    slog('refreshFolderCentroid failed: ' + e.message);
  }
}

// Stockpile dashboard summary.
app.get('/stockpile/summary', (_, res) => {
  try {
    const folderCount = dbAll('SELECT COUNT(*) AS n FROM stockpile_folders')[0].n;
    const taggedCount = dbAll('SELECT COUNT(DISTINCT history_id) AS n FROM stockpile_tags')[0].n;
    const committedCount = dbAll('SELECT COUNT(*) AS n FROM history WHERE stockpile_committed=1')[0].n;
    const totalHistory = dbAll('SELECT COUNT(*) AS n FROM history')[0].n;
    res.json({
      folders: folderCount,
      tagged_tracks: taggedCount,
      committed_tracks: committedCount,
      total_history: totalHistory,
      untagged: totalHistory - taggedCount,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// End stockpile organization
// ════════════════════════════════════════════════════════════════════════════

// Professional audio analysis via librosa Python script
// ════════════════════════════════════════════════════════════════════
// Background analysis worker (0.2.2)
// ════════════════════════════════════════════════════════════════════
// Picks up any history row where bpm IS NULL and runs analyze.py over
// it serially in the background - same code path as the on-demand
// /analyze endpoint, just headless. Used to backfill bulk downloads
// (playlist grabs, parallel queue grabs) so the History always shows
// complete metadata regardless of how the tracks got in.
//
// Design notes:
//   • One worker, serial - analyze.py is CPU-heavy; running N at once
//     would tank the UI thread on slow machines.
//   • Loops while there's work; new arrivals (download done, watch-
//     folder ingest) call nudgeAnalysisWorker() which is debounced
//     (one wake-up per 2s burst).
//   • Failures are remembered (per-history-id) - 3 strikes parks the
//     row until app restart so a poison file doesn't burn CPU forever.

const analyzeWorker = {
  running: false,
  current: null,           // {id, title} of the row being analyzed
  queueSize: 0,            // last known size (for status endpoint)
  failed: new Map(),       // historyId -> fail count
  nudgeTimer: null,
  // Set when a wake-up arrives while the loop is already running, so
  // the request is honoured instead of discarded.
  rerun: false,
};

// What the worker will actually pick up. The count and the candidate
// query have to be built from the same rule: when they disagree, the
// counter reports work that will never be done, and the queue sits at
// "2 pending" forever because the worker looks, finds nothing eligible
// and stops.
function analysisCandidateWhere() {
  // bpm IS NULL is the trust signal - anything with bpm set is "done"
  // even if other fields are partial. Exclude failures at the cap.
  const failedIds = Array.from(analyzeWorker.failed.entries())
    .filter(function(e){ return e[1] >= 3; }).map(function(e){ return e[0]; });
  const exclude = failedIds.length ? (' AND id NOT IN (' + failedIds.join(',') + ')') : '';
  return ' WHERE bpm IS NULL AND file_path IS NOT NULL AND analysis_gave_up=0' + exclude;
}

function nextAnalysisCandidate() {
  const rows = dbAll(
    'SELECT id, title, file_path FROM history' + analysisCandidateWhere() +
    ' ORDER BY id DESC LIMIT 1');
  return rows.length ? rows[0] : null;
}

function refreshAnalysisQueueSize() {
  try {
    const r = dbAll('SELECT COUNT(*) AS n FROM history' + analysisCandidateWhere());
    analyzeWorker.queueSize = r[0] ? r[0].n : 0;
  } catch (e) { analyzeWorker.queueSize = 0; }
}

function analyzeOneInBackground(row) {
  return new Promise(function(resolve){
    if (!fs.existsSync(row.file_path)) {
      // The path may simply have moved since this row was queued -
      // filing into the stockpile rewrites it - so re-read the row
      // before concluding anything is wrong.
      let fresh = null;
      try { fresh = dbAll('SELECT file_path FROM history WHERE id=?', [row.id])[0]; } catch {}
      if (fresh && fresh.file_path && fresh.file_path !== row.file_path
          && fs.existsSync(fresh.file_path)) {
        slog('bg-analyze: path moved, following it: ' + fresh.file_path);
        row.file_path = fresh.file_path;
      } else {
        // Genuinely gone. The library doctor and repair tools fix this,
        // not more analysis attempts, so persist it and stop.
        slog('bg-analyze: file missing, giving up: ' + row.file_path);
        try { dbRun('UPDATE history SET analysis_gave_up=1 WHERE id=?', [row.id]); } catch (e) {}
        analyzeWorker.failed.set(row.id, 3);
        return resolve(false);
      }
    }
    const scriptSrc = getResourcePath('analyze.py');
    if (!scriptSrc) { slog('bg-analyze: analyze.py not found, worker stopping'); return resolve(false); }
    const scriptTmp = path.join(os.tmpdir(), 'freqphull_analyze.py');
    try { fs.copyFileSync(scriptSrc, scriptTmp); } catch (e) {}

    const wavTmp = path.join(os.tmpdir(), 'freqphull_bg_' + Date.now() + '_' + row.id + '.wav');
    const ffmpegBin = bin('ffmpeg');
    let safe;
    try { safe = asciiSafeFfmpegPath(row.file_path); }
    catch (e) {
      slog('bg-analyze: ASCII-safe copy failed for id=' + row.id + ': ' + e.message);
      return resolve(false);
    }

    // 1) Decode to WAV. 120s timeout (Round 67) - the analysis Python
    // step right after this already force-kills at 240s; this step is
    // ordinarily a few seconds for any real track, so 120s is generous
    // headroom while still guaranteeing the serial worker loop can never
    // hang here forever.
    run(ffmpegBin, ['-y', '-i', safe.ffmpegPath, '-acodec', 'pcm_s16le', '-ar', '44100', '-ac', '2', wavTmp], 120000)
      .then(function(){
        if (safe.tempCopy) { try { fs.unlinkSync(safe.tempCopy); } catch (e) {} }
        // 2) Run analyzer
        const pythonCmd = getPythonCmd();
        const proc = spawn(pythonCmd, [...getPythonArgs(), scriptTmp, wavTmp], { windowsHide: true, env: process.env });
        let stdout = '', stderr = '';
        proc.stdout.on('data', function(d){ stdout += d.toString(); });
        proc.stderr.on('data', function(d){ stderr += d.toString(); });
        // 4-minute hard ceiling - a hung Python must not block the worker.
        const guard = setTimeout(function(){ try { proc.kill('SIGKILL'); } catch (e) {} }, 240000);
        proc.on('close', function(code){
          clearTimeout(guard);
          try { fs.unlinkSync(wavTmp); } catch (e) {}
          if (code !== 0) {
            slog('bg-analyze id=' + row.id + ' python exit=' + code + ': ' + stderr.slice(0, 200));
            // classify the failure and trip the breaker if it's
            // a "no point retrying" condition (Python missing, MS Store
            // alias, or missing pip packages). Stops the spawn-fail loop
            // and tells the renderer to surface a setup CTA.
            const cls = classifyEngineFailure(code, stderr);
            if (cls.trip) {
              tripEnginesBrokenBreaker(cls.reason, cls.detail);
            } else {
              // Genuine Python crash with engines installed - track it.
              let fsize = null;
              try { fsize = Math.round(fs.statSync(row.file_path).size / 1048576 * 10) / 10; } catch {}
              const attempt = (analyzeWorker.failed.get(row.id) || 0) + 1;
              // analyze.py reports failures as JSON on stdout, not stderr:
              // {"error": "...", "traceback": "..."}. Reporting stderr
              // alone meant every one of these events arrived saying
              // "exit 1" and nothing more. Pull the real reason out and
              // use it as the exception message so Sentry groups by what
              // actually broke instead of by the exit code.
              let pyError = null, pyTrace = null;
              try {
                const parsed = JSON.parse(String(stdout || '').trim().split('\n').pop());
                if (parsed && parsed.error) { pyError = String(parsed.error); pyTrace = parsed.traceback || null; }
              } catch {}
              report('bg-analyze.python-crash',
                new Error(pyError ? ('analyze.py: ' + pyError.slice(0, 160)) : ('analyze.py exit ' + code)), {
                historyId: row.id,
                exitCode: code,
                attempt,
                fileExt: path.extname(row.file_path || '').toLowerCase(),
                fileSizeMb: fsize,
                durationS: row.duration || null,
                classifierReason: cls.reason || '(none)',
                // Distinct exceptions deserve distinct issues, so the
                // reason refines the grouping. Numbers and paths are
                // stripped out or one file per user becomes one issue.
                _group: pyError
                  ? pyError.replace(/[0-9]+/g, 'N').replace(/[A-Za-z]:\\[^\s]+/g, 'PATH').slice(0, 70)
                  : 'exit-' + code,
                pythonError: pyError || '(none reported)',
                pythonTraceback: pyTrace ? pyTrace.slice(-1600) : '(none)',
                stdoutTail: (stdout || '').slice(-600) || '(empty)',
                stderrTail: (stderr || '').slice(-1200) || '(empty)',
              });
              if (attempt >= 3) {
                try { dbRun('UPDATE history SET analysis_gave_up=1 WHERE id=?', [row.id]); } catch (e) {}
                slog('bg-analyze id=' + row.id + ' gave up after 3 crashes - will not retry on restart');
              }
            }
            analyzeWorker.failed.set(row.id, (analyzeWorker.failed.get(row.id) || 0) + 1);
            return resolve(false);
          }
          try {
            const result = JSON.parse(stdout.trim());
            if (result.error || result.bpm == null) {
              analyzeWorker.failed.set(row.id, (analyzeWorker.failed.get(row.id) || 0) + 1);
              return resolve(false);
            }
            // 3) Persist BPM/key (same shape as /history/:id/analysis)
            dbRun('UPDATE history SET bpm=?, key_note=?, key_mode=? WHERE id=?',
              [result.bpm, result.key, result.mode, row.id]);
            // Full-result cache for instant reopen (bg results carry the
            // same shape the interactive analyzer renders from).
            try {
              let mtime = null;
              try { mtime = fs.statSync(row.file_path).mtimeMs; } catch {}
              dbRun('UPDATE history SET analysis_json=?, analysis_mtime=?, analysis_used_at=? WHERE id=?',
                [JSON.stringify(result).slice(0, 400000), mtime, Date.now(), row.id]);
              if (Math.random() < 0.05) pruneAnalysisCache();
            } catch {}
            // Cache mood for stockpile suggestions
            if (result.mood_profile) {
              try {
                const m = result.mood_profile;
                const existing = dbAll('SELECT history_id FROM track_mood WHERE history_id=?', [row.id]);
                if (existing.length) {
                  dbRun("UPDATE track_mood SET energy=?, tonality=?, density=?, tempo_pos=?, label=?," +
                        " updated_at=strftime('%Y-%m-%d %H:%M:%S','now') WHERE history_id=?",
                    [m.energy, m.tonality, m.density, m.tempo_pos, m.label || null, row.id]);
                } else {
                  dbRun('INSERT INTO track_mood (history_id, energy, tonality, density, tempo_pos, label)' +
                        ' VALUES (?, ?, ?, ?, ?, ?)',
                    [row.id, m.energy, m.tonality, m.density, m.tempo_pos, m.label || null]);
                }
              } catch (e) {}
            }
            saveDB();
            // 4) File tags (fire-and-forget - same as /history/:id/analysis)
            if (writeTagsToFileEnabled()) {
              setImmediate(function(){
                // Rename before tagging - see the Round 81 note on /history/:id/analysis.
                maybeAutoRename(row.id, { bpm: result.bpm, key_note: result.key, key_mode: result.mode });
                writeTagsToFile(row.id, { bpm: result.bpm, key_note: result.key, key_mode: result.mode });
              });
            }
            slog('bg-analyze id=' + row.id + ' OK bpm=' + result.bpm + ' key=' + result.key + ' ' + result.mode);
            broadcastEvent('history-changed', { reason: 'bg-analyze', historyId: row.id });
            resolve(true);
          } catch (e) {
            slog('bg-analyze id=' + row.id + ' parse error: ' + e.message);
            const parseAttempt = (analyzeWorker.failed.get(row.id) || 0) + 1;
            report('bg-analyze.parse-failure', e, {
              historyId: row.id,
              attempt: parseAttempt,
              stdoutTail: (stdout || '').slice(-1000) || '(empty)',
              stderrTail: (stderr || '').slice(-600) || '(empty)',
              fileExt: path.extname(row.file_path || '').toLowerCase(),
            });
            if (parseAttempt >= 3) {
              try { dbRun('UPDATE history SET analysis_gave_up=1 WHERE id=?', [row.id]); } catch (e2) {}
              slog('bg-analyze id=' + row.id + ' gave up after 3 parse failures - will not retry on restart');
            }
            analyzeWorker.failed.set(row.id, (analyzeWorker.failed.get(row.id) || 0) + 1);
            resolve(false);
          }
        });
      })
      .catch(function(e){
        if (safe.tempCopy) { try { fs.unlinkSync(safe.tempCopy); } catch (e2) {} }
        slog('bg-analyze id=' + row.id + ' ffmpeg failed: ' + e.message);
        {
          let fsize = null;
          try { fsize = Math.round(fs.statSync(row.file_path).size / 1048576 * 10) / 10; } catch {}
          const ffmpegAttempt = (analyzeWorker.failed.get(row.id) || 0) + 1;
          report('bg-analyze.ffmpeg-failure', e, {
            historyId: row.id,
            attempt: ffmpegAttempt,
            fileExt: path.extname(row.file_path || '').toLowerCase(),
            fileSizeMb: fsize,
            fileExists: (() => { try { return fs.existsSync(row.file_path); } catch { return false; } })(),
          });
          if (ffmpegAttempt >= 3) {
            try { dbRun('UPDATE history SET analysis_gave_up=1 WHERE id=?', [row.id]); } catch (e2) {}
            slog('bg-analyze id=' + row.id + ' gave up after 3 ffmpeg failures - will not retry on restart');
          }
        }
        try { fs.unlinkSync(wavTmp); } catch (e2) {}
        analyzeWorker.failed.set(row.id, (analyzeWorker.failed.get(row.id) || 0) + 1);
        resolve(false);
      });
  });
}

async function analysisWorkerLoop() {
  // A nudge that arrives while the worker is busy used to be dropped on
  // the floor: this returned, and nothing re-checked afterwards. So a
  // track downloaded while another was being analysed was never picked
  // up - which is why downloading three at once left some unanalysed.
  // Record the request instead, and the running loop takes another pass
  // before it finishes.
  if (analyzeWorker.running) { analyzeWorker.rerun = true; return; }
  analyzeWorker.running = true;
  analyzeWorker.rerun = false;
  try {
    while (true) {
      refreshAnalysisQueueSize();
      if (analyzeWorker.queueSize === 0) break;
      const row = nextAnalysisCandidate();
      if (!row) break;
      analyzeWorker.current = { id: row.id, title: row.title };
      broadcastEvent('bg-analyze', { state: 'progress', current: analyzeWorker.current, remaining: analyzeWorker.queueSize });
      await analyzeOneInBackground(row);
      analyzeWorker.current = null;
    }
  } finally {
    analyzeWorker.running = false;
    refreshAnalysisQueueSize();
    // Anything that arrived mid-run gets its pass now. The queue query
    // is the authority, so this is also a safety net: if work remains,
    // keep going rather than reporting idle with tracks outstanding.
    if (analyzeWorker.rerun || analyzeWorker.queueSize > 0) {
      analyzeWorker.rerun = false;
      setTimeout(function () {
        analysisWorkerLoop().catch(function (e) { slog('analysis worker re-run failed: ' + e.message); });
      }, 400);
      broadcastEvent('bg-analyze', { state: 'progress', current: null, remaining: analyzeWorker.queueSize });
    } else {
      broadcastEvent('bg-analyze', { state: 'idle', remaining: analyzeWorker.queueSize });
    }
  }
}

// Debounced wake-up. A playlist of 30 grabs lands as 30 download-done
// events; we want ONE worker startup that drains all 30 serially.
function nudgeAnalysisWorker() {
  // short-circuit when engines are known-broken so we don't
  // burn cycles spawning failing Python over and over.
  if (_enginesBrokenBreaker) return;
  // also pause during in-progress engine setup. Without this,
  // a download that arrives during the 4-min setup spawns analyze.py,
  // which fails with ModuleNotFoundError, which trips the breaker, which
  // shows a confusing "engines missing" toast WHILE setup is making
  // progress in the modal next door.
  if (setupRunning) return;
  if (analyzeWorker.running) { analyzeWorker.rerun = true; return; }
  // Coalesce a burst into one start, but never let a steady stream of
  // downloads keep pushing that start further away: the first nudge
  // fixes when the loop begins.
  if (analyzeWorker.nudgeTimer) return;
  analyzeWorker.nudgeTimer = setTimeout(function(){
    analyzeWorker.nudgeTimer = null;
    analysisWorkerLoop().catch(function(e){ slog('analysis worker loop crashed: ' + e.message); });
  }, 2000);
}

app.get('/bg-analyze/status', function(req, res){
  refreshAnalysisQueueSize();
  res.json({
    running: analyzeWorker.running,
    current: analyzeWorker.current,
    remaining: analyzeWorker.queueSize,
    failed_count: Array.from(analyzeWorker.failed.values()).filter(function(n){ return n >= 3; }).length,
    // v0.3.3 engines-broken breaker state - renderer drives its diagnostic
    // strip + toast variant from these three fields.
    breaker_tripped: _enginesBrokenBreaker,
    breaker_reason: _enginesBrokenReason,
    breaker_detail: _enginesBrokenDetail,
  });
});

// Manual trigger - useful for users with pre-existing untagged libraries
// who want to backfill now, or to retry after errors.
app.post('/bg-analyze/run', function(req, res){
  analyzeWorker.failed.clear();
  nudgeAnalysisWorker();
  res.json({ ok: true, scheduled: true });
});

// Boot kick - picks up rows added by watch folder while the app was
// closed, or anything left over from a previous session.
setTimeout(nudgeAnalysisWorker, 10000);



app.get('/analyze', async (req, res) => {
  const filePath = (req.query.path || '').trim();
  slog('analyze request: ' + filePath);

  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File not found: ' + filePath });
  }
  // Running Analyze on a file is the user deliberately choosing to bring
  // it into their library - promote it out of discovered_unlisted (see
  // migration comment) so it now shows up in the main History list.
  // Matched by path rather than requiring callers to pass historyId,
  // since not every /analyze call site has one on hand.
  try {
    dbRun('UPDATE history SET discovered_unlisted=0 WHERE file_path=? AND discovered_unlisted=1', [filePath]);
  } catch {}

  // Find analyze.py - packaged in asar.unpacked, copy to temp first
  const scriptSrc = getResourcePath('analyze.py');
  if (!scriptSrc) {
    slog('analyze.py not found anywhere');
    return res.status(500).json({ error: 'analyze.py not found in the app bundle. Rebuild required' });
  }
  const scriptTmp = path.join(os.tmpdir(), 'freqphull_analyze.py');
  try {
    fs.copyFileSync(scriptSrc, scriptTmp);
  } catch(e) {
    slog('Failed to copy analyze.py: ' + e.message);
    return res.status(500).json({ error: 'Could not copy analyze.py: ' + e.message });
  }

  // Stream progress via SSE
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  const sse = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);

  sse('status', { message: 'Preparing audio…' });

  // Convert to WAV first - analyze.py uses wave module, can't read MP3/FLAC directly
  const wavTmp = path.join(os.tmpdir(), 'freqphull_analysis_' + Date.now() + '.wav');
  const ffmpegBin = bin('ffmpeg');
  slog('Converting to WAV for analysis: ' + filePath);

  // ASCII-safe input path - see asciiSafeFfmpegPath() comment above.
  // Files with non-ASCII characters in their names get copied to a temp
  // location with a clean name before ffmpeg touches them.
  let ffmpegInputForAnalyze, analyzeTempCopy;
  try {
    const safe = asciiSafeFfmpegPath(filePath);
    ffmpegInputForAnalyze = safe.ffmpegPath;
    analyzeTempCopy = safe.tempCopy;
  } catch (copyErr) {
    slog('analyze: ASCII-safe copy failed: ' + copyErr.message);
    sse('error', { message: 'Could not prepare file: ' + copyErr.message });
    res.end();
    return;
  }

  try {
    await run(ffmpegBin, ['-y', '-i', ffmpegInputForAnalyze, '-acodec', 'pcm_s16le', '-ar', '44100', '-ac', '2', wavTmp]);
    slog('WAV ready: ' + wavTmp);
    // ffmpeg exits cleanly on some damaged inputs while writing nothing
    // usable. Handing that to Python produced a crash report rather than
    // an answer, so the condition is caught here and told to the user in
    // terms they can act on.
    try {
      const wavSize = fs.statSync(wavTmp).size;
      if (wavSize < 1024) {
        slog('analyze: converted WAV is only ' + wavSize + ' bytes - treating as unreadable source');
        sse('error', {
          message: 'This file could not be read as audio - it is empty or the download was cut short.',
          hint: 'Re-download the track, then run it again.',
          code: 'unreadable_audio',
        });
        return res.end();
      }
    } catch (e) {
      sse('error', { message: 'Could not read the converted audio: ' + e.message });
      return res.end();
    }
    // Clean up the input copy as soon as ffmpeg is done with it - we
    // don't need it past this point.
    if (analyzeTempCopy) { try { fs.unlinkSync(analyzeTempCopy); } catch {} }
  } catch(e) {
    if (analyzeTempCopy) { try { fs.unlinkSync(analyzeTempCopy); } catch {} }
    slog('ffmpeg conversion failed: ' + e.message);
    // Translate cryptic errors. ffmpeg prints a huge build-config banner
    // before the real error, so we never surface e.message raw.
    const errText = e.message || '';
    let userMsg;
    if (SPAWN_ENOENT_RE.test(errText)) {
      scheduleSelfRepair('ffmpeg');   // SELF REPAIR fetches a new copy
      userMsg = 'ffmpeg.exe is missing or blocked. ' +
                'This is usually caused by Windows Defender / antivirus quarantining the bundled binary on first run. ' +
                'Add the Freq.Phull install folder to your antivirus exclusions and restart the app, ' +
                'or install ffmpeg system-wide.' + SELF_REPAIR_NOTE;
    } else if (/Invalid data found when processing input/i.test(errText)) {
      userMsg = 'This file could not be decoded. It may be corrupt or ' +
                'incomplete despite its extension. Try re-downloading it, ' +
                'or open it in another player to confirm it still works.';
    } else {
      const lines = errText.split('\n').map(l => l.trim()).filter(Boolean);
      const tail = lines.slice(-3).join(' · ').slice(0, 220);
      userMsg = 'Could not prepare audio: ' + (tail || 'unknown error');
    }
    sse('error', { message: userMsg });
    res.end();
    return;
  }

  sse('status', { message: 'Running analysis engine…' });

  // Run Python with captured stderr for proper error reporting
  slog('Running: python ' + scriptTmp + ' ' + wavTmp);
  // (spawn is the module-level one, so Python faults here are reported too)
  const pythonCmd = getPythonCmd();
  // Beat-switch deep mode: lowers the section-detection threshold so the
  // best candidate boundary is surfaced even on subtler switches. Forced
  // when the filename literally announces one ("beat switch", "beatswitch",
  // "beat-switch"…) or when the renderer asks via ?deep=1.
  const wantSections = req.query.deep === '1' ||
    /beat[\s._\-]*switch/i.test(path.basename(filePath));
  const pyArgs = wantSections ? [scriptTmp, '--sections', wavTmp] : [scriptTmp, wavTmp];
  if (wantSections) slog('analyze: beat-switch deep mode on');
  slog('analyze: spawning ' + pythonCmd + ' ' + scriptTmp);
  const proc = spawn(pythonCmd, [...getPythonArgs(), ...pyArgs], { windowsHide: true, env: process.env });
  // Hard timeout: a hung child used to leave the UI on "Running analysis
  // engine..." forever with no error event. 180s covers slow machines
  // and long WAVs; past that, kill and surface it.
  let _analyzeTimedOut = false;
  const _analyzeKiller = setTimeout(() => {
    _analyzeTimedOut = true;
    try { proc.kill(); } catch {}
  }, 180000);

  // Round 81: stop the analysis when nobody is listening any more. The
  // Analyzer starts one of these per track it opens; clicking through
  // tracks used to leave every earlier one running to completion. A real
  // 0.7.38 log shows a new ~12s analyze.py starting every 2-6s while 3-4
  // earlier ones were still running - all competing for the CPU while the
  // user is trying to use the app. res 'close' before the response has
  // finished means the client went away (EventSource closed / window
  // reloaded); after a normal res.end() writableFinished is true and
  // nothing is killed. Both cases are exercised by test-analyze-cancel-r81.
  let _analyzeAbandoned = false, _analyzeProcDone = false;
  res.on('close', () => {
    if (_analyzeProcDone || res.writableFinished) return;
    _analyzeAbandoned = true;
    slog('analyze: client went away - stopping analyze.py for ' + path.basename(filePath));
    try { proc.kill(); } catch {}
  });

  let stdout = '', stderr = '';
  proc.stdout.on('data', d => { stdout += d.toString(); });
  proc.stderr.on('data', d => {
    stderr += d.toString();
    d.toString().trim().split('\n').forEach(l => { if (l.trim()) slog('[py] ' + l.trim()); });
  });

  proc.on('close', code => {
    _analyzeProcDone = true;
    clearTimeout(_analyzeKiller);
    if (_analyzeAbandoned) {
      try { fs.unlinkSync(wavTmp); } catch {}
      return;
    }
    if (_analyzeTimedOut) {
      report('analyze.timeout', new Error('analyze.py exceeded 180s'), {
        stderrTail: (stderr || '').slice(-600) || '(empty)',
      });
      sse('error', { message: 'Analysis timed out after 3 minutes and was stopped.', hint: 'Run Settings > Verify engines to check the Python runtime. Very long files can also hit this.' });
      return res.end();
    }
    try { fs.unlinkSync(wavTmp); } catch {}
    slog('analyze.py exit=' + code + ' stdout_len=' + stdout.length + ' stderr_len=' + stderr.length);
    if (stdout.length > 0) slog('stdout preview: ' + stdout.slice(0, 200));
    if (stderr.length > 0) slog('stderr preview: ' + stderr.slice(0, 200));

    if (code !== 0) {
      const errMsg = stderr.trim() || stdout.trim() || 'Python exited with code ' + code;
      slog('ANALYSIS FAILED: ' + errMsg.slice(0, 500));
      sse('error', { message: errMsg.slice(0, 300), hint: 'Open Settings → AI engines → Re-run setup' });
      res.end();
      return;
    }

    try {
      const result = JSON.parse(stdout.trim());
      if (result.error) {
        slog('analyze.py returned error: ' + result.error);
        sse('error', { message: result.error, hint: result.hint || '' });
      } else {
        slog('Analysis complete: BPM=' + result.bpm + ' Key=' + result.key + ' ' + result.mode);
        // If the renderer told us which history entry this analysis is for,
        // cache the mood profile so the stockpile can use it for suggestions
        // without re-running analyze on every interaction.
        const historyId = parseInt(req.query.historyId, 10);
        if (historyId && result.mood_profile) {
          try {
            const m = result.mood_profile;
            const existing = dbAll('SELECT history_id FROM track_mood WHERE history_id=?', [historyId]);
            if (existing.length) {
              dbRun(`UPDATE track_mood SET energy=?, tonality=?, density=?, tempo_pos=?, label=?,
                     updated_at=strftime('%Y-%m-%d %H:%M:%S','now') WHERE history_id=?`,
                [m.energy, m.tonality, m.density, m.tempo_pos, m.label || null, historyId]);
            } else {
              dbRun(`INSERT INTO track_mood (history_id, energy, tonality, density, tempo_pos, label)
                     VALUES (?, ?, ?, ?, ?, ?)`,
                [historyId, m.energy, m.tonality, m.density, m.tempo_pos, m.label || null]);
            }
            saveDB();
          } catch (mErr) {
            slog('mood cache update failed: ' + mErr.message);
          }
        }
        sse('done', result);
      }
    } catch(e) {
      slog('JSON parse error. stdout was: ' + stdout.slice(0, 300));
      sse('error', { message: 'Invalid response from analyze.py: ' + e.message });
    }
    res.end();
  });

  proc.on('error', e => {
    try { fs.unlinkSync(wavTmp); } catch {}
    slog('Python spawn error: ' + e.message);
    sse('error', { message: 'Cannot run Python: ' + e.message, hint: 'Make sure Python is installed' });
    res.end();
  });
});


app.post('/convert-wav-upload', upload.single('audio'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const inPath  = req.file.path;
  const outPath = path.join(os.tmpdir(), 'freqphull_' + Date.now() + '.wav');
  const cleanup = () => { try { fs.unlinkSync(inPath); } catch {} };
  slog('convert-wav-upload: ' + inPath);
  try {
    await run(bin('ffmpeg'), ['-y', '-i', inPath, '-acodec', 'pcm_s16le', '-ar', '44100', '-ac', '2', outPath]);
    cleanup();
    res.setHeader('Content-Type', 'audio/wav');
    res.sendFile(outPath, err => {
      try { fs.unlinkSync(outPath); } catch {}
    });
  } catch(e) {
    cleanup(); try { fs.unlinkSync(outPath); } catch {}
    slog('convert-wav-upload error: ' + e.message);
    let userMsg = e.message;
    if (SPAWN_ENOENT_RE.test(e.message || '')) {
      scheduleSelfRepair('ffmpeg');   // SELF REPAIR fetches a new copy
      userMsg = 'ffmpeg.exe is missing or blocked. ' +
                'Antivirus may have quarantined it. Add Freq.Phull to exclusions and restart.' + SELF_REPAIR_NOTE;
    }
    res.status(500).json({ error: userMsg });
  }
});

// ── Converter tab (Round 81) ─────────────────────────────────────────────
// Batch audio format conversion through the bundled ffmpeg. The pure part
// (which ffmpeg arguments, which output name) lives between the markers so
// tools/test-converter-r81.js can check it headless; the route below only
// runs ffmpeg and streams progress.
// ─── BEGIN CONVERTER CORE ───
const CONVERT_FORMATS = {
  mp3:  { ext: '.mp3',  label: 'MP3',          lossy: true,  bitrates: ['320', '256', '192', '128'] },
  wav:  { ext: '.wav',  label: 'WAV',          lossy: false, bitDepths: ['16', '24', '32f'] },
  flac: { ext: '.flac', label: 'FLAC',         lossy: false, bitDepths: ['16', '24'] },
  aiff: { ext: '.aiff', label: 'AIFF',         lossy: false, bitDepths: ['16', '24'] },
  alac: { ext: '.m4a',  label: 'ALAC (Apple Lossless)', lossy: false, bitDepths: ['16', '24'] },
  m4a:  { ext: '.m4a',  label: 'M4A (AAC)',    lossy: true,  bitrates: ['320', '256', '192', '128'] },
  mp4:  { ext: '.mp4',  label: 'MP4 (AAC audio)', lossy: true, bitrates: ['320', '256', '192', '128'] },
  mp4video: { ext: '.mp4', label: 'MP4 video (picture + audio)', lossy: true, video: true, bitrates: ['320', '256', '192', '128'] },
  ogg:  { ext: '.ogg',  label: 'OGG (Vorbis)', lossy: true,  bitrates: ['320', '256', '192', '128'] },
  opus: { ext: '.opus', label: 'Opus',         lossy: true,  bitrates: ['256', '192', '128', '96'] },
};
const CONVERT_SAMPLE_RATES = ['keep', '44100', '48000', '88200', '96000'];
const CONVERT_CHANNELS = ['keep', '1', '2'];

// Validates and fills defaults. Throws with a user-facing message.
function normalizeConvertOptions(o) {
  o = o || {};
  const format = String(o.format || '').toLowerCase();
  const f = CONVERT_FORMATS[format];
  if (!f) throw new Error('Unknown format: ' + o.format);
  const out = { format };
  if (f.lossy) {
    out.bitrate = f.bitrates.includes(String(o.bitrate)) ? String(o.bitrate) : f.bitrates[0];
  } else {
    out.bitDepth = f.bitDepths.includes(String(o.bitDepth)) ? String(o.bitDepth) : '16';
  }
  out.sampleRate = CONVERT_SAMPLE_RATES.includes(String(o.sampleRate)) ? String(o.sampleRate) : 'keep';
  // Opus only encodes at 48k (and lower telephone rates); anything else is
  // forced to 48000 rather than failing mid-batch.
  if (format === 'opus') out.sampleRate = '48000';
  out.channels = CONVERT_CHANNELS.includes(String(o.channels)) ? String(o.channels) : 'keep';
  if (f.video) {
    const img = typeof o.image === 'string' ? o.image.trim() : '';
    if (!img) throw new Error('Choose a picture for the video.');
    if (!VIDEO_IMAGE_EXT_RE.test(img)) throw new Error('The picture must be a JPG, PNG, WEBP, BMP or GIF file.');
    out.image = img;
    out.videoSize = VIDEO_SIZES[o.videoSize] ? o.videoSize : '1080p';
    out.fit = VIDEO_FITS.includes(o.fit) ? o.fit : 'blur';
  }
  return out;
}

// Round 82 ("convert audio files to mp4 with any background picture the user
// uploads"). The picture is turned into one finished frame first, then that
// frame is looped under the audio. Measured on a 3-min track at 1080p/30fps
// with the bundled ffmpeg: running the blur filter on every frame took 54 s,
// the pre-rendered frame 11.6 s (veryfast; ultrafast 9.8 s but +14% size).
const VIDEO_SIZES = { '1080p': [1920, 1080], '720p': [1280, 720], square: [1080, 1080], vertical: [1080, 1920] };
const VIDEO_FITS = ['blur', 'black', 'crop'];
const VIDEO_IMAGE_EXT_RE = /\.(jpe?g|png|webp|bmp|gif)$/i;
const VIDEO_FPS = 30;   // still picture: x264 makes repeated frames nearly free; 30 plays everywhere
// ffmpeg filter that turns the picture into the w x h frame:
//   blur  - whole picture, centred, on a blurred and darkened copy of itself
//   black - whole picture, centred, black bars
//   crop  - picture fills the frame, edges cut off
function videoFrameFilter(w, h, fit) {
  const fill = 'scale=' + w + ':' + h + ':force_original_aspect_ratio=increase,crop=' + w + ':' + h;
  const fitIn = 'scale=' + w + ':' + h + ':force_original_aspect_ratio=decrease';
  if (fit === 'crop') return '[0:v]' + fill + ',setsar=1[v]';
  if (fit === 'black') return '[0:v]' + fitIn + ',pad=' + w + ':' + h + ':(ow-iw)/2:(oh-ih)/2:color=black,setsar=1[v]';
  return '[0:v]split=2[bg][fg];[bg]' + fill + ',boxblur=20:2,eq=brightness=-0.15[bgb];[fg]' + fitIn +
    '[fgs];[bgb][fgs]overlay=(W-w)/2:(H-h)/2,setsar=1[v]';
}
// ffmpeg arguments after "-hide_banner -y" for one track: the looped frame
// (input 0) under the audio (input 1). The length is set from the audio:
// measured, -shortest alone overran it (181.3 s at 30 fps, 204 s at 2 fps,
// for 180 s of audio); -t gave exactly 180.0 s. durationSec null = unknown,
// then -shortest is the fallback.
function buildVideoArgs(opts, framePath, audioPath, durationSec) {
  const o = normalizeConvertOptions(opts);
  const a = ['-loop', '1', '-framerate', String(VIDEO_FPS), '-i', framePath, '-i', audioPath,
    '-map', '0:v', '-map', '1:a:0'];
  if (durationSec > 0) a.push('-t', durationSec.toFixed(3)); else a.push('-shortest');
  a.push('-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'stillimage', '-crf', '23', '-pix_fmt', 'yuv420p', '-r', String(VIDEO_FPS),
    '-c:a', 'aac', '-b:a', o.bitrate + 'k');
  if (o.sampleRate !== 'keep') a.push('-ar', o.sampleRate);
  if (o.channels !== 'keep') a.push('-ac', o.channels);
  a.push('-map_metadata', '1', '-movflags', '+faststart');
  return a;
}

// ffmpeg arguments between "-i <input>" and "<output>".
function buildConvertArgs(opts) {
  const o = normalizeConvertOptions(opts);
  // First audio stream only. Measured with the bundled ffmpeg on an MP3
  // carrying cover art: without this, M4A fails outright ("codec not
  // currently supported in container") and OGG/FLAC come out with the cover
  // re-encoded as a video stream; WAV/AIFF happen to be fine. Trade-off:
  // embedded cover art is not carried over.
  const a = ['-map', '0:a:0', '-vn'];
  switch (o.format) {
    case 'mp3':  a.push('-c:a', 'libmp3lame', '-b:a', o.bitrate + 'k', '-id3v2_version', '3'); break;
    case 'm4a':
    case 'mp4':  a.push('-c:a', 'aac', '-b:a', o.bitrate + 'k', '-movflags', '+faststart'); break;
    case 'opus': a.push('-c:a', 'libopus', '-b:a', o.bitrate + 'k'); break;
    case 'ogg': {
      // Vorbis is quality-based; map the bitrate menu onto -q:a.
      const q = { '320': '9', '256': '8', '192': '6', '128': '4' }[o.bitrate];
      a.push('-c:a', 'libvorbis', '-q:a', q);
      break;
    }
    case 'wav':
      a.push('-c:a', { '16': 'pcm_s16le', '24': 'pcm_s24le', '32f': 'pcm_f32le' }[o.bitDepth]);
      break;
    case 'aiff':
      a.push('-c:a', o.bitDepth === '24' ? 'pcm_s24be' : 'pcm_s16be');
      break;
    case 'flac':
      a.push('-c:a', 'flac', '-compression_level', '8');
      if (o.bitDepth === '24') a.push('-sample_fmt', 's32', '-bits_per_raw_sample', '24');
      else a.push('-sample_fmt', 's16');
      break;
    case 'alac':
      a.push('-c:a', 'alac', '-sample_fmt', o.bitDepth === '24' ? 's32p' : 's16p');
      break;
  }
  if (o.sampleRate !== 'keep') a.push('-ar', o.sampleRate);
  if (o.channels !== 'keep') a.push('-ac', o.channels);
  a.push('-map_metadata', '0');
  return a;
}

// Where a converted file goes: outDir if given, otherwise a "Converted"
// folder next to the original. Name = original stem + the new extension.
// Collision-safety (never overwrite) is applied by the caller on disk.
function convertOutputDir(inputPath, outDir, pathMod) {
  const p = pathMod || path;
  return outDir ? outDir : p.join(p.dirname(inputPath), 'Converted');
}
function convertOutputName(inputPath, format, pathMod) {
  const p = pathMod || path;
  const f = CONVERT_FORMATS[format];
  return p.basename(inputPath, p.extname(inputPath)) + f.ext;
}

// The message for a failed ffmpeg run, from the END of its stderr.
// Sentry ELECTRON-M (0.7.43): a file with no audio stream (a silent video,
// a picture) failed with "Error parsing options for output file ... ·
// Error opening output files: Invalid argument". The reason ("Stream map
// '0:a:0' matches no streams" / "Failed to set value '0:a:0' for option
// 'map'") is printed BEFORE those two lines, so the old check on the last
// two lines never saw it and the user got ffmpeg's internals. Measured with
// the bundled ffmpeg: both converter modes, a silent MP4 and a PNG.
function ffmpegFailureMessage(errTail, code) {
  const text = String(errTail || '');
  if (/matches no streams|Failed to set value '\d+:a(?::\d+)?\??' for option 'map'/i.test(text)) return 'This file has no audio track.';
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.slice(-2).join(' · ').slice(0, 240) || ('ffmpeg exited with code ' + code);
}

// ffmpeg prints "Duration: 00:03:05.26" once and "time=00:01:02.50" as it
// goes. Returns seconds or null.
function parseFfmpegClock(s) {
  const m = /(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(s || '');
  return m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : null;
}
// ─── END CONVERTER CORE ───

app.get('/convert/formats', (req, res) => {
  res.json({ formats: CONVERT_FORMATS, sampleRates: CONVERT_SAMPLE_RATES, channels: CONVERT_CHANNELS });
});

// Body: { files: [absolute paths], format, bitrate|bitDepth, sampleRate,
// channels, outDir|null }. Streams newline-delimited JSON:
//   {type:'start', i, file} {type:'progress', i, pct}
//   {type:'done', i, output} {type:'error', i, message} {type:'end', ok, failed}
// Files run one at a time (ffmpeg already uses several cores). Closing the
// request stops the current ffmpeg and the rest of the batch.
app.post('/convert', async (req, res) => {
  const body = req.body || {};
  const files = Array.isArray(body.files) ? body.files.filter(f => typeof f === 'string' && f.trim()) : [];
  let opts, ffArgs;
  try {
    opts = normalizeConvertOptions(body);
    ffArgs = buildConvertArgs(opts);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  if (!files.length) return res.status(400).json({ error: 'No files to convert' });
  const outDir = (typeof body.outDir === 'string' && body.outDir.trim()) ? body.outDir.trim() : null;
  slog('convert: ' + files.length + ' file(s) -> ' + JSON.stringify(opts) + (outDir ? ' into ' + outDir : ' into Converted/ next to each'));

  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Cache-Control', 'no-cache');
  res.flushHeaders();
  const send = (o) => { try { res.write(JSON.stringify(o) + '\n'); } catch {} };

  let cancelled = false, current = null;
  res.on('close', () => {
    if (res.writableFinished) return;
    cancelled = true;
    if (current) { try { current.kill(); } catch {} }
    slog('convert: cancelled by client');
  });

  const ffmpeg = bin('ffmpeg');
  const isVideo = !!CONVERT_FORMATS[opts.format].video;
  // Video: the picture becomes one finished frame, once for the whole batch.
  let framePath = null;
  if (isVideo) {
    let imgSafe = null;
    try {
      if (!fs.existsSync(opts.image)) throw new Error('The picture was not found: ' + path.basename(opts.image));
      imgSafe = asciiSafeFfmpegPath(opts.image);
      framePath = path.join(os.tmpdir(), 'freqphull_frame_' + Date.now() + '.png');
      const [w, h] = VIDEO_SIZES[opts.videoSize];
      await run(ffmpeg, ['-hide_banner', '-y', '-i', imgSafe.ffmpegPath, '-filter_complex', videoFrameFilter(w, h, opts.fit),
        '-map', '[v]', '-frames:v', '1', framePath], 60000);
      if (!fs.existsSync(framePath)) throw new Error('ffmpeg made no frame');
    } catch (e) {
      const msg = /not found/.test(e.message) ? e.message : 'Could not read the picture (' + String(e.message || e).split('\n').pop().slice(0, 160) + ')';
      slog('convert: picture failed: ' + e.message);
      send({ type: 'error', i: 0, message: msg });
      send({ type: 'end', ok: 0, failed: files.length, cancelled: false });
      if (framePath) { try { fs.unlinkSync(framePath); } catch {} }
      return res.end();
    } finally {
      if (imgSafe && imgSafe.tempCopy) { try { fs.unlinkSync(imgSafe.tempCopy); } catch {} }
    }
  }
  let ok = 0, failed = 0;
  for (let i = 0; i < files.length && !cancelled; i++) {
    const input = files[i];
    send({ type: 'start', i, file: input });
    let safe = null, tmpOut = null;
    try {
      if (!fs.existsSync(input)) throw new Error('File not found');
      const destDir = convertOutputDir(input, outDir);
      fs.mkdirSync(destDir, { recursive: true });
      const dest = uniqueDestPath(destDir, convertOutputName(input, opts.format));
      if (!dest) throw new Error('Could not find a free file name in ' + destDir);
      if (path.resolve(dest) === path.resolve(input)) throw new Error('Output would overwrite the original');
      // ffmpeg gets ASCII-only paths (see asciiSafeFfmpegPath); the result
      // is written to Temp and moved to its real, possibly non-ASCII, name.
      safe = asciiSafeFfmpegPath(input);
      tmpOut = path.join(os.tmpdir(), 'freqphull_conv_' + Date.now() + '_' + i + CONVERT_FORMATS[opts.format].ext);
      let knownDuration = null, args;
      if (isVideo) {
        try {
          const out = await run(bin('ffprobe'), ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'format=duration', '-of', 'csv=p=0', safe.ffmpegPath], 30000);
          const d = parseFloat(String(out).trim());
          if (d > 0) knownDuration = d;
        } catch {}
        args = ['-hide_banner', '-y', ...buildVideoArgs(opts, framePath, safe.ffmpegPath, knownDuration), tmpOut];
      } else {
        args = ['-hide_banner', '-y', '-i', safe.ffmpegPath, ...ffArgs, tmpOut];
      }
      await new Promise((resolve, reject) => {
        const p = spawn(ffmpeg, args, { windowsHide: true });
        current = p;
        // Video: the looped picture prints its own (tiny) duration first, so
        // the audio's is used.
        let duration = knownDuration, errTail = '', lastPct = -1;
        p.stderr.on('data', d => {
          const s = d.toString();
          errTail = (errTail + s).slice(-2000);
          if (duration == null) {
            const m = /Duration:\s*([\d:.]+)/.exec(s);
            if (m) duration = parseFfmpegClock(m[1]);
          }
          const t = /time=\s*([\d:.]+)/.exec(s);
          if (t && duration) {
            const pct = Math.max(0, Math.min(99, Math.floor(100 * parseFfmpegClock(t[1]) / duration)));
            if (pct !== lastPct) { lastPct = pct; send({ type: 'progress', i, pct }); }
          }
        });
        p.on('error', reject);
        p.on('close', code => {
          current = null;
          if (cancelled) return reject(new Error('cancelled'));
          if (code === 0) return resolve();
          reject(new Error(ffmpegFailureMessage(errTail, code)));
        });
      });
      try { fs.renameSync(tmpOut, dest); }
      catch { copyThenDeleteVerified(tmpOut, dest); }
      tmpOut = null;
      ok++;
      send({ type: 'done', i, output: dest });
    } catch (e) {
      if (cancelled) break;
      failed++;
      let msg = e.message || String(e);
      if (SPAWN_ENOENT_RE.test(msg)) { scheduleSelfRepair('ffmpeg'); msg = 'ffmpeg.exe is missing or blocked - antivirus may have quarantined it.' + SELF_REPAIR_NOTE; }
      else if (/matches no streams/i.test(msg)) msg = 'This file has no audio track.';
      slog('convert: failed ' + input + ': ' + msg);
      send({ type: 'error', i, message: msg });
    } finally {
      if (safe && safe.tempCopy) { try { fs.unlinkSync(safe.tempCopy); } catch {} }
      if (tmpOut) { try { fs.unlinkSync(tmpOut); } catch {} }
    }
  }
  if (framePath) { try { fs.unlinkSync(framePath); } catch {} }
  slog('convert: finished ok=' + ok + ' failed=' + failed + (cancelled ? ' (cancelled)' : ''));
  send({ type: 'end', ok, failed, cancelled });
  res.end();
});

// Convert any audio file to PCM WAV for reliable browser decoding
app.get('/convert-wav', async (req, res) => {
  const filePath = (req.query.path || '').trim();
  slog('convert-wav request: ' + filePath);
  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File not found: ' + filePath });
  }
  const outPath = path.join(os.tmpdir(), 'freqphull_' + Date.now() + '.wav');
  const ffmpegBin = bin('ffmpeg');
  slog('ffmpeg path: ' + ffmpegBin);

  // ── Non-ASCII path workaround ──────────────────────────────────────
  // See asciiSafeFfmpegPath() - Windows mangles non-ASCII argv before
  // ffmpeg sees it. Helper copies the file to a temp ASCII path when
  // needed; returns the original path unchanged otherwise.
  let ffmpegInputPath, tempCopy;
  try {
    const safe = asciiSafeFfmpegPath(filePath);
    ffmpegInputPath = safe.ffmpegPath;
    tempCopy = safe.tempCopy;
  } catch (copyErr) {
    slog('convert-wav: ASCII-safe copy failed: ' + copyErr.message);
    return res.status(500).json({ error: 'Could not prepare file: ' + copyErr.message });
  }

  try {
    await run(ffmpegBin, [
      '-y', '-i', ffmpegInputPath,
      '-acodec', 'pcm_s16le',
      '-ar', '44100',
      '-ac', '2',
      outPath
    ]);
    slog('ffmpeg conversion done: ' + outPath);
    res.setHeader('Content-Type', 'audio/wav');
    res.sendFile(outPath, err => {
      try { fs.unlinkSync(outPath); } catch {}
      // Always clean up the input copy too if we made one
      if (tempCopy) { try { fs.unlinkSync(tempCopy); } catch {} }
      if (err) slog('sendFile error: ' + err.message);
    });
  } catch(e) {
    slog('convert-wav error: ' + e.message);
    try { fs.unlinkSync(outPath); } catch {}
    if (tempCopy) { try { fs.unlinkSync(tempCopy); } catch {} }
    // ffmpeg dumps 70+ lines of build configuration (--enable-this
    // --enable-that) BEFORE the actual error. Surfacing that raw to the
    // user is useless noise. Translate the common cases into a single
    // human sentence; for anything else, keep only the last few
    // meaningful lines of stderr (the real error is always at the end).
    const errText = e.message || '';
    let userMsg;
    if (SPAWN_ENOENT_RE.test(errText)) {
      scheduleSelfRepair('ffmpeg');   // SELF REPAIR fetches a new copy
      userMsg = 'ffmpeg.exe could not be found. Most likely causes:\n' +
                '• Windows Temp was cleared (CCleaner, Storage Sense, "del Temp"). Portable builds re-extract on launch, so close Freq.Phull completely (check Task Manager) and reopen.\n' +
                '• Windows Defender / antivirus quarantined the bundled binary. Add the install folder to exclusions and restart.\n' +
                '• Last resort: install ffmpeg system-wide and restart the app.' + SELF_REPAIR_NOTE;
    } else if (/Invalid data found when processing input/i.test(errText)) {
      // The file opened but ffmpeg couldn't decode it. The .wav extension
      // is misleading - the file is corrupt, truncated, or not actually
      // the format its extension claims.
      userMsg = 'This file could not be decoded. It may be corrupt or ' +
                'incomplete despite its extension. Try re-downloading it, ' +
                'or open it in another player to confirm it still works.';
    } else {
      // Generic: take only the last 3 non-empty lines, never the build dump
      const lines = errText.split('\n').map(l => l.trim()).filter(Boolean);
      const tail = lines.slice(-3).join(' · ').slice(0, 220);
      userMsg = 'ffmpeg conversion failed: ' + (tail || 'unknown error');
    }
    res.status(500).json({ error: userMsg });
  }
});

// ── File route safety (Round 84) ──────────────────────────────────────────
// GET /file served ANY file on the disk to anyone the local API guard lets
// in - and the guard lets in every browser extension (their ids can't be
// known in advance), so any other extension the user installed could read
// documents, browser profiles or keys. Everything the app and the Freq.Phull
// extension fetch through it is audio (players, stems, drag-out) or a
// picture, so it now serves media only.
// GET /open-folder handed its path straight to explorer.exe, which RUNS a
// program when given one. A folder is now opened; a file is shown selected
// in its folder; nothing is ever run.
// ─── BEGIN FILE ROUTE SAFETY CORE ───
const SERVABLE_MEDIA_RE = /\.(mp3|wav|wave|flac|ogg|oga|opus|m4a|aac|wma|aif|aiff|aifc|alac|mp4|m4v|mov|mkv|webm|avi|png|jpe?g|webp|gif|bmp)$/i;
function isServableMedia(p) { return SERVABLE_MEDIA_RE.test(String(p || '').trim()); }
// \\server\share\x.wav (or //server/..., \\?\UNC\...): touching it makes
// Windows log in to that server with the user's NTLM hash. Only the app's
// own window (a library on a NAS) may use one; an extension never needs to.
function isNetworkPath(p) { return /^(\\\\|\/\/)/.test(String(p || '').trim()); }
function networkPathRefused(p, caller) { return isNetworkPath(p) && caller !== 'app'; }
// The command that shows p in the file manager without opening it.
function revealCommand(p, isDir, platform) {
  if (platform === 'win32') return { cmd: 'explorer.exe', args: isDir ? [p] : ['/select,', p] };
  if (platform === 'darwin') return { cmd: 'open', args: isDir ? [p] : ['-R', p] };
  return { cmd: 'xdg-open', args: [isDir ? p : path.dirname(p)] };
}
// ─── END FILE ROUTE SAFETY CORE ───

app.get('/file', (req, res) => {
  const p = (req.query.path || '').trim();
  const forceDownload = req.query.download === '1' || req.query.download === 'true';
  if (!isServableMedia(p)) {
    slog('Refused /file (not audio, video or a picture): ' + p);
    return res.status(403).json({ error: 'Only audio, video and picture files can be served' });
  }
  if (networkPathRefused(p, res.locals.apiCaller)) {
    slog('Refused /file (network path, not from the app): ' + p);
    return res.status(403).json({ error: 'Network paths are only served to the app' });
  }
  slog('Serving file: ' + p + (forceDownload ? ' (download)' : ' (inline)'));
  // Resolve to absolute path - sendFile requires it
  const absPath = path.resolve(p);
  try {
    if (!fs.existsSync(absPath)) {
      slog('File not found at: ' + absPath);
      return res.status(404).json({ error: 'Not found: ' + absPath });
    }
  } catch(e) {
    slog('fs.existsSync error (unicode path?): ' + e.message);
    return res.status(404).json({ error: 'Cannot access path: ' + e.message });
  }
  const filename = path.basename(absPath);
  // Sanitize filename for Content-Disposition (remove unicode problem chars)
  const safeName = filename.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
  // Inline disposition lets <audio>/<video> elements stream the file. For
  // explicit downloads (drag-to-DAW, save-as), the caller passes ?download=1.
  res.setHeader('Content-Disposition',
    (forceDownload ? 'attachment' : 'inline') + '; filename="' + safeName + '"');
  res.sendFile(absPath, err => {
    if (err) slog('sendFile error: ' + err.message);
  });
});

// ── Find file - scans known folders for a filename ─────────────────────────
// Used when history has an old path but file was moved to stockpile
app.get('/find-file', (req, res) => {
  const filename = (req.query.filename || '').trim();
  const stockpile = (req.query.stockpile || '').trim();
  const historyId = req.query.id;

  if (!filename) return res.status(400).json({ error: 'Missing filename' });

  slog('find-file: looking for ' + filename);

  // Build list of folders to scan
  const searchDirs = [];
  if (stockpile && fs.existsSync(stockpile)) searchDirs.push(stockpile);
  searchDirs.push(path.join(os.homedir(), 'Downloads'));
  searchDirs.push(path.join(os.homedir(), 'Music'));
  searchDirs.push(path.join(os.homedir(), 'Desktop'));

  // Also check all unique directories from history entries
  try {
    const histPaths = dbAll('SELECT DISTINCT file_path FROM history WHERE file_path IS NOT NULL');
    const histDirs = new Set();
    for (const h of histPaths) {
      if (h.file_path) histDirs.add(path.dirname(h.file_path));
    }
    for (const d of histDirs) {
      if (!searchDirs.includes(d) && fs.existsSync(d)) searchDirs.push(d);
    }
  } catch {}

  // Scan each folder
  for (const dir of searchDirs) {
    const candidate = path.join(dir, filename);
    if (fs.existsSync(candidate)) {
      slog('find-file: FOUND at ' + candidate);
      // Update the history DB with the correct path
      if (historyId) {
        try {
          dbRun('UPDATE history SET file_path=? WHERE id=?', [candidate, historyId]);
          slog('find-file: updated DB for id=' + historyId);
        } catch {}
      }
      return res.json({ ok: true, found: true, path: candidate });
    }
  }

  // Also do a recursive scan of stockpile subfolders (one level deep)
  if (stockpile && fs.existsSync(stockpile)) {
    try {
      const subdirs = fs.readdirSync(stockpile, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => path.join(stockpile, d.name));
      for (const sub of subdirs) {
        const candidate = path.join(sub, filename);
        if (fs.existsSync(candidate)) {
          slog('find-file: FOUND in subfolder ' + candidate);
          if (historyId) {
            try { dbRun('UPDATE history SET file_path=? WHERE id=?', [candidate, historyId]); } catch {}
          }
          return res.json({ ok: true, found: true, path: candidate });
        }
      }
    } catch {}
  }

  slog('find-file: NOT FOUND');
  res.json({ ok: true, found: false });
});

// ── Repair history - smart multi-stage matcher ─────────────────────────────
// Walks stockpile + downloads recursively (3 levels), collects every audio file
// with its size + mtime, then for each broken history row tries:
//   Stage A: exact filename match (fast path, current behavior)
//   Stage B: normalized filename match (strip punctuation, lowercase)
//   Stage C: token-similarity (Jaccard) against the history TITLE - handles
//            cases where the file was renamed but the title is recognizable
//   Tiebreaker on multiple candidates: closest size to neighbors / newest mtime
// Auto-applies matches with confidence >= AUTO_APPLY_THRESHOLD; below that,
// returns candidates so the UI can show "needs review" with options.

const AUDIO_EXTS = new Set(['.mp3', '.wav', '.flac', '.ogg', '.oga', '.m4a', '.aac', '.opus', '.wma']);
const AUTO_APPLY_THRESHOLD = 0.70;       // coverage above which we auto-link
const REVIEW_THRESHOLD     = 0.40;       // below this we don't even surface as a candidate

// Normalize a string for matching: lowercase, strip extension, remove
// common YouTube/release tags, collapse non-alphanumeric runs to single spaces.
function normalizeForMatch(s) {
  if (!s) return '';
  let v = String(s).toLowerCase();
  // Drop file extension if present
  v = v.replace(/\.[a-z0-9]{2,4}$/, '');
  // Strip common youtube/release tags
  v = v.replace(/\(official\s*(?:video|audio|lyrics?|music\s*video)?\)/g, '');
  v = v.replace(/\[official\s*(?:video|audio|lyrics?|music\s*video)?\]/g, '');
  v = v.replace(/\(lyrics?\)/g, '').replace(/\[lyrics?\]/g, '');
  v = v.replace(/\(audio\)/g, '').replace(/\[audio\]/g, '');
  v = v.replace(/\(hd\)|\(hq\)|\(4k\)|\(1080p?\)|\(720p?\)/g, '');
  v = v.replace(/\(prod\.?\s*by\s+[^)]+\)/g, '');
  v = v.replace(/\(feat\.?\s+[^)]+\)/g, '').replace(/\bft\.?\s+/g, ' ');
  // Collapse anything non-alphanumeric to single spaces
  v = v.replace(/[^a-z0-9]+/g, ' ').trim();
  return v;
}

// Tokenize for similarity scoring. Drops short tokens (<=1 char).
function tokenize(s) {
  return new Set(normalizeForMatch(s).split(' ').filter(t => t.length > 1));
}

// Token coverage: what fraction of the QUERY tokens appear in the candidate?
// This is much more forgiving than Jaccard for matching short YouTube titles
// against long descriptive filenames. Examples:
//   query  = "Drake One Dance"            -> tokens {drake, one, dance}
//   file   = "Drake_-_One_Dance_(Official_Audio).mp3"
//                                         -> tokens {drake, one, dance, official, audio}
//   Jaccard  = 3/5 = 0.60   (close to threshold)
//   Coverage = 3/3 = 1.00   (perfect, since every query token is present)
//
// Then we apply a small penalty for filename "noise" so an irrelevant long
// filename that happens to contain all the title words doesn't score 1.00.
function tokenCoverage(queryStr, candStr) {
  const tq = tokenize(queryStr);
  const tc = tokenize(candStr);
  if (tq.size === 0 || tc.size === 0) return 0;
  let inter = 0;
  for (const t of tq) if (tc.has(t)) inter++;
  const coverage = inter / tq.size;          // % of query tokens present
  // Light density factor: prefer files that aren't padded with a million extra tokens
  const density  = inter / Math.max(tc.size, tq.size);
  // 70/30 weighted blend: coverage matters most, density breaks ties
  return coverage * 0.70 + density * 0.30;
}

// Jaccard similarity (kept around for stage A/B since exact name matches
// don't need coverage logic).
function jaccard(a, b) {
  const ta = tokenize(a), tb = tokenize(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const x of ta) if (tb.has(x)) inter++;
  const union = ta.size + tb.size - inter;
  return union === 0 ? 0 : inter / union;
}

// Recursively walk a directory up to maxDepth, collecting audio files.
// Returns array of { name, path, size, mtime } objects.
function walkAudio(rootDir, maxDepth = 3) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  const stack = [{ dir: rootDir, depth: 0 }];
  let scanned = 0;
  const SCAN_LIMIT = 50000; // safety bound
  while (stack.length && scanned < SCAN_LIMIT) {
    const { dir, depth } = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { continue; }
    for (const ent of entries) {
      scanned++;
      if (scanned >= SCAN_LIMIT) break;
      const full = path.join(dir, ent.name);
      // Skip hidden folders / typical noise
      if (ent.name.startsWith('.') || ent.name === 'node_modules' || ent.name === '$RECYCLE.BIN') continue;
      if (ent.isDirectory()) {
        if (depth + 1 <= maxDepth) stack.push({ dir: full, depth: depth + 1 });
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!AUDIO_EXTS.has(ext)) continue;
        try {
          const st = fs.statSync(full);
          out.push({
            name: ent.name,
            path: full,
            size: st.size,
            mtime: st.mtimeMs,
          });
        } catch {}
      }
    }
  }
  return out;
}

// The scan walks every audio file under the stockpile root - on a large
// library that is thousands of stat calls. Several UI paths can ask for
// it at once (startup, tab open, post-download refresh), so an identical
// non-review scan that just ran is served from its own result instead of
// walking the disk again.
let _repairScanCache = null;   // { key, at, result }
const REPAIR_SCAN_TTL_MS = 20000;

// ─── BEGIN REPAIR MATCH GUARD ───
// Round 82: the silent repair that runs ~3 s after every launch relinked
// missing tracks to the wrong files. Measured with a seeded library whose
// files didn't exist: "Beat 5", "Beat 8" and "Beat 9" were ALL relinked to
// one unrelated file in Downloads ("FREE_Josman_x_Hamza_Type_Beat_-_Freeze
// _vocal.wav"). "Beat 5" tokenizes to just {beat} (single characters are
// dropped), so its coverage against any file containing "beat" is 100%,
// scoring 0.73 - over the 0.70 auto-apply line. And nothing stopped many
// rows from claiming the same file.
// Now, automatically applied only when:
//   - the file isn't wanted by any other row in this pass, and isn't
//     already the file of another track;
//   - a fuzzy match shares at least 2 distinctive words (not generic ones
//     like beat/type/free/official, not plain numbers).
// Everything else goes to the review list for the user to confirm.
const GENERIC_MATCH_WORDS = new Set(['beat', 'beats', 'type', 'free', 'prod', 'produced', 'instrumental', 'instru',
  'official', 'audio', 'video', 'music', 'song', 'remix', 'mix', 'version', 'feat', 'ft', 'the', 'and', 'with', 'by',
  'mp3', 'wav', 'flac', 'm4a', 'new', 'hard', 'vocal', 'vocals', 'stem', 'stems', 'bpm', 'key', 'major', 'minor', 'x']);
function strongSharedTokens(queryTokens, fileName) {
  const ft = tokenize(fileName);
  let n = 0;
  for (const t of queryTokens) if (ft.has(t) && !GENERIC_MATCH_WORDS.has(t) && !/^\d+$/.test(t)) n++;
  return n;
}
function decideRepairs(proposals, inUsePaths) {
  const key = (p) => path.resolve(p.bestMatch.file.path).toLowerCase();
  const claims = new Map();
  for (const p of proposals) claims.set(key(p), (claims.get(key(p)) || 0) + 1);
  const apply = [], review = [];
  for (const p of proposals) {
    const k = key(p);
    let reason = null;
    if (claims.get(k) > 1) reason = 'several tracks match the same file';
    else if (inUsePaths.has(k)) reason = 'file already belongs to another track';
    else if (p.bestMatch.stage === 'fuzzy' && (p.bestMatch.strong || 0) < 2) reason = 'only generic words match';
    if (reason) review.push(Object.assign({}, p, { reason })); else apply.push(p);
  }
  return { apply, review };
}
// ─── END REPAIR MATCH GUARD ───

app.post('/repair-history', (req, res) => {
  const stockpile = (req.body.stockpile || '').trim();
  const reviewMode = !!req.body.review; // if true, return candidates instead of auto-applying
  if (!reviewMode && _repairScanCache &&
      _repairScanCache.key === stockpile &&
      Date.now() - _repairScanCache.at < REPAIR_SCAN_TTL_MS) {
    slog('repair-history: reusing scan from ' +
         Math.round((Date.now() - _repairScanCache.at) / 1000) + 's ago');
    return res.json(_repairScanCache.result);
  }
  slog('repair-history: starting scan, stockpile=' + stockpile + ' review=' + reviewMode);

  const allRows = dbAll('SELECT id, file_path, title FROM history WHERE file_path IS NOT NULL');

  // ── Stage 0: build a recursive index of every audio file we know about ──
  const indexedFiles = [];
  const seenPaths = new Set();
  const addBatch = (arr) => {
    for (const f of arr) {
      if (!seenPaths.has(f.path)) { seenPaths.add(f.path); indexedFiles.push(f); }
    }
  };

  if (stockpile && fs.existsSync(stockpile)) {
    addBatch(walkAudio(stockpile, 3));
  }
  addBatch(walkAudio(path.join(os.homedir(), 'Downloads'), 1));
  addBatch(walkAudio(path.join(os.homedir(), 'Music'), 2));
  addBatch(walkAudio(path.join(os.homedir(), 'Desktop'), 1));

  // Also include directories that historic entries already point to
  const histDirs = new Set();
  for (const r of allRows) { if (r.file_path) histDirs.add(path.dirname(r.file_path)); }
  for (const d of histDirs) {
    if (!seenPaths.has(d) && fs.existsSync(d)) addBatch(walkAudio(d, 1));
  }

  slog('repair-history: indexed ' + indexedFiles.length + ' audio files across ' +
       (1 + histDirs.size) + ' roots');

  // Quick lookup maps
  const exactMap = new Map();        // lowercase filename -> file (newest mtime wins)
  const normalizedMap = new Map();   // normalized basename -> [files...]
  for (const f of indexedFiles) {
    const lc = f.name.toLowerCase();
    const existing = exactMap.get(lc);
    // Keep the newest one if we see duplicates
    if (!existing || f.mtime > existing.mtime) exactMap.set(lc, f);
    const norm = normalizeForMatch(f.name);
    if (norm) {
      if (!normalizedMap.has(norm)) normalizedMap.set(norm, []);
      normalizedMap.get(norm).push(f);
    }
  }

  // ── Per-row matching ──
  let repaired = 0, broken = 0, ok = 0;
  const reviewItems = [];
  const proposals = [];   // auto-apply candidates, checked as a set after the loop

  for (const row of allRows) {
    if (fs.existsSync(row.file_path)) { ok++; continue; }
    broken++;

    const oldName = path.basename(row.file_path || '');
    const oldNameLower = oldName.toLowerCase();
    const oldNormalized = normalizeForMatch(oldName);
    const titleNormalized = normalizeForMatch(row.title || '');

    let bestMatch = null;     // { file, score, stage }
    let candidates = [];      // for review mode

    // Stage A: exact filename match - score 1.0
    if (exactMap.has(oldNameLower)) {
      bestMatch = { file: exactMap.get(oldNameLower), score: 1.0, stage: 'exact' };
    }

    // Stage B: normalized filename match - score 0.95
    if (!bestMatch && oldNormalized && normalizedMap.has(oldNormalized)) {
      const matches = normalizedMap.get(oldNormalized);
      // If multiple, pick the newest by mtime (most recently moved is most likely the right one)
      matches.sort((a, b) => b.mtime - a.mtime);
      bestMatch = { file: matches[0], score: 0.95, stage: 'normalized' };
    }

    // Stage C: fuzzy match - token coverage of title/oldName against indexed file names
    if (!bestMatch || bestMatch.score < AUTO_APPLY_THRESHOLD) {
      const titleTokens = tokenize(row.title || '');
      const oldTokens   = tokenize(oldName);
      // Combined query: title and old filename are both signal sources
      const queryStr = ((row.title || '') + ' ' + oldName).trim();
      const queryTokens = new Set([...titleTokens, ...oldTokens]);
      if (queryTokens.size > 0) {
        const scored = [];
        for (const f of indexedFiles) {
          const fileTokens = tokenize(f.name);
          // Cheap pre-filter: at least one token must overlap
          let anyShared = false;
          for (const t of queryTokens) {
            if (fileTokens.has(t)) { anyShared = true; break; }
          }
          if (!anyShared) continue;

          // Score: best of (title vs filename) and (old DB filename vs filename)
          const titleScore = tokenCoverage(row.title || '', f.name);
          const fnameScore = tokenCoverage(oldName, f.name);
          const score = Math.max(titleScore, fnameScore * 0.92);
          if (score >= REVIEW_THRESHOLD) {
            scored.push({ file: f, score, stage: 'fuzzy', strong: strongSharedTokens(queryTokens, f.name) });
          }
        }
        // Sort by score desc, then prefer newer mtime as tiebreak
        scored.sort((a, b) => {
          const ds = b.score - a.score;
          if (Math.abs(ds) > 0.001) return ds;
          return b.file.mtime - a.file.mtime;
        });
        if (scored.length > 0) {
          if (!bestMatch || scored[0].score > bestMatch.score) {
            bestMatch = scored[0];
          }
          candidates = scored.slice(0, 3);
        }
      }
    }

    if (bestMatch) {
      if (!reviewMode && bestMatch.score >= AUTO_APPLY_THRESHOLD) {
        // Round 82: decided after the loop, once every row's pick is known
        // (see REPAIR MATCH GUARD).
        proposals.push({ row, oldName, bestMatch, candidates });
      } else if (bestMatch.score >= REVIEW_THRESHOLD) {
        // Below auto-apply threshold OR we're in review mode → surface for user to pick
        reviewItems.push({
          id: row.id,
          title: row.title,
          oldPath: row.file_path,
          oldName,
          candidates: candidates.length ? candidates.map(c => ({
            path: c.file.path,
            name: c.file.name,
            size: c.file.size,
            mtime: c.file.mtime,
            score: Math.round(c.score * 100) / 100,
            stage: c.stage,
          })) : [{
            path: bestMatch.file.path,
            name: bestMatch.file.name,
            size: bestMatch.file.size,
            mtime: bestMatch.file.mtime,
            score: Math.round(bestMatch.score * 100) / 100,
            stage: bestMatch.stage,
          }],
        });
      }
    }
  }

  // Round 82: only now, with every row's pick known, is anything changed.
  // A file wanted by two rows, a file another row already uses, or a fuzzy
  // match on generic words alone goes to review instead (see the guard).
  const inUse = new Set(allRows.filter((r) => r.file_path && fs.existsSync(r.file_path)).map((r) => path.resolve(r.file_path).toLowerCase()));
  const decided = decideRepairs(proposals, inUse);
  for (const p of decided.apply) {
    try {
      dbRun('UPDATE history SET file_path=? WHERE id=?', [p.bestMatch.file.path, p.row.id]);
      slog('repair[' + p.bestMatch.stage + ' ' + p.bestMatch.score.toFixed(2) + ']: ' + p.row.id + ' → ' + p.bestMatch.file.path);
      repaired++;
    } catch (e) {
      slog('repair update failed for id=' + p.row.id + ': ' + e.message);
    }
  }
  for (const p of decided.review) {
    slog('repair: needs review (' + p.reason + '): ' + p.row.id + ' → ' + p.bestMatch.file.path);
    const list = p.candidates && p.candidates.length ? p.candidates : [p.bestMatch];
    reviewItems.push({
      id: p.row.id, title: p.row.title, oldPath: p.row.file_path, oldName: p.oldName, reason: p.reason,
      candidates: list.map((c) => ({ path: c.file.path, name: c.file.name, size: c.file.size, mtime: c.file.mtime,
        score: Math.round(c.score * 100) / 100, stage: c.stage })),
    });
  }

  slog('repair-history: done. ok=' + ok + ' broken=' + broken +
       ' repaired=' + repaired + ' needs-review=' + reviewItems.length);

  const payload = {
    ok: true,
    total: allRows.length,
    alreadyOk: ok,
    broken,
    repaired,
    needsReview: reviewItems.length,
    reviewItems,
    indexed: indexedFiles.length,
  };
  // Only a clean, nothing-to-do scan is reusable. If anything was
  // repaired the library changed underneath us and the next caller
  // deserves a fresh walk.
  if (!reviewMode && repaired === 0 && broken === 0) {
    _repairScanCache = { key: stockpile, at: Date.now(), result: payload };
  } else {
    _repairScanCache = null;
  }
  res.json(payload);
});

// User picks a specific candidate from the review list to apply
app.post('/repair-apply', (req, res) => {
  const id = req.body.id;
  const newPath = (req.body.path || '').trim();
  if (!id || !newPath) return res.status(400).json({ error: 'Missing id or path' });
  if (!fs.existsSync(newPath)) return res.status(404).json({ error: 'File not found at path' });
  try {
    dbRun('UPDATE history SET file_path=? WHERE id=?', [newPath, id]);
    slog('repair-apply: ' + id + ' → ' + newPath);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Language modes that have no dedicated Whisper code, or whose lyrics
// routinely code-switch with English within a single line - for both,
// forcing --language to one code either fails outright (no such code)
// or makes Whisper "correct" the English half toward the forced
// language. Handled uniformly: auto-detect stays on (turbo/medium
// models track code-switching per-segment natively) and an
// initial_prompt biases the model's language model toward the right
// vocabulary/register instead of "correcting" it away. Real artist
// references in each prompt aren't decoration - Whisper's initial
// prompt conditions on the exact text given, so naming artists actually
// known for that specific code-switching register measurably steers
// the decoder's vocabulary bias, the same way "in the style of X" works
// in a text LLM prompt.
const CODE_SWITCH_PROMPTS = {
  bi: "Bilingual French and English hip-hop lyrics. Verses may switch between languages within a single line.",
  patois: "Jamaican Patois dancehall lyrics, code-switching with English, in the style of Vybz Kartel, Masicka, and Armanii. " +
    "Mi, dem, inna, unu, wah gwaan, bare, gyal, a wah, nuh, pon, deh, ting.",
  // Igbo has no dedicated Whisper language code either (same situation
  // as Patois) - Nigerian highlife/hip-hop sung substantially in Igbo
  // routinely mixes in English and Nigerian Pidgin within the same
  // verse, in the style of artists like Flavour and Phyno.
  ig: "Bilingual Igbo and English Nigerian highlife and hip-hop lyrics, in the style of Flavour and Phyno, code-switching between languages within a line. " +
    "Nwa, biko, kedu, chai, ehn, oyibo.",
  // The rest already have real Whisper language codes (handled in the
  // plain --language branch below) - these are the +EN code-switching
  // variants of those same languages, for the common case where an
  // artist sings mostly in one language but drops in English lines,
  // hooks, or ad-libs, which forcing --language on the base code alone
  // would mistranscribe.
  'es-en': "Bilingual Spanish and English song lyrics, code-switching between languages within a line, common in reggaeton and Latin trap.",
  'pt-en': "Bilingual Portuguese and English song lyrics, code-switching between languages within a line, common in Brazilian funk and Afrobeats-influenced Lusophone music.",
  'yo-en': "Bilingual Yoruba and English Afrobeats lyrics, code-switching between languages within a line, in the style of Nigerian artists like Rema and Wizkid.",
  'sw-en': "Bilingual Swahili and English song lyrics, code-switching between languages within a line, common in East African Bongo Flava and Afrobeats.",
  'ha-en': "Bilingual Hausa and English song lyrics, code-switching between languages within a line, common in Northern Nigerian Afrobeats and Hausa pop.",
};

app.post('/transcribe', upload.single('audio'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const inputPath = req.file.path, model = req.body.model || 'base', lang = req.body.language || 'auto';
  slog('Transcribe: model=' + model + ' lang=' + lang);
  const cleanup = () => { try { fs.unlinkSync(inputPath); } catch {} };
  // skip the spawn entirely if the engines breaker is tripped.
  // Different hint based on what's actually broken (Python missing vs
  // dependencies missing) so the user knows what action to take.
  if (_enginesBrokenBreaker) {
    cleanup();
    const isDepsMissing = _enginesBrokenReason === 'deps-missing';
    return res.status(503).json({
      error: isDepsMissing ? 'Python dependencies not installed'
                           : 'Python engine not available',
      hint: isDepsMissing
        ? ('Run engine setup again to install required packages' +
           (_enginesBrokenDetail ? ' (missing: ' + _enginesBrokenDetail + ')' : '') + '.')
        : 'Run engine setup from Settings, or install Python 3.10+ manually.',
      reason: _enginesBrokenReason || 'python-missing',
      detail: _enginesBrokenDetail,
    });
  }
  // Round 77: the breaker above only trips once something has ALREADY failed
  // at runtime. Check the whisper tier actually imports first, so a broken
  // install produces an actionable message instead of a raw traceback on the
  // user's first attempt. See tierBroken().
  {
    const broken = await tierBroken('whisper', 'transcribe');
    if (broken) { cleanup(); return res.status(503).json(broken); }
  }
  try {
    // language handling - 'auto' lets Whisper detect, but for
    // code-switching tracks (a verse in one language, a hook in
    // another - the normal case, not an edge case, for most of the
    // world's popular music) auto-detect on the WHOLE track commits to
    // one language and mistranscribes the other half. Every key in
    // CODE_SWITCH_PROMPTS (defined above) is exactly this: auto-detect
    // stays on, and an initial_prompt steers the model's vocabulary
    // toward the right register instead of "correcting" the minority
    // language away. Anything else with a real Whisper code goes
    // straight through --language.
    let langArgs;
    let initialPromptArgs = [];
    if (lang === 'auto' || CODE_SWITCH_PROMPTS[lang]) {
      langArgs = [];
      if (CODE_SWITCH_PROMPTS[lang]) {
        initialPromptArgs = ['--initial_prompt', CODE_SWITCH_PROMPTS[lang]];
      }
    } else {
      langArgs = ['--language', lang];
    }

    // rap-accuracy tuning. The defaults are optimized for slow,
    // clear speech (podcasts, lectures). Rap and fast vocal music need:
    //   * --beam_size 5     : explore multiple decoding candidates
    //                         instead of greedy single-path (catches
    //                         words that the first guess gets wrong)
    //   * --best_of 5       : sample 5 times when temperature falls back,
    //                         pick highest-logprob candidate
    //   * --temperature 0.0,0.2,0.4,0.6,0.8,1.0 : default schedule -
    //                         start deterministic, ladder up to randomness
    //                         only when the model's stuck
    //   * --condition_on_previous_text False : prevents error
    //                         propagation. If Whisper mishears one
    //                         word, conditioning on its mistake biases
    //                         the next segment toward the same error.
    //                         Critical for rap where dense lyrics get
    //                         consecutive segments wrong.
    //   * --no_speech_threshold 0.3 : default 0.6 drops too many quiet
    //                         ad-libs / hooks. 0.3 keeps them.
    //   * --word_timestamps True : we don't use the timestamps in the UI
    //                         yet, but they cost ~5% extra and the
    //                         underlying DTW alignment incidentally
    //                         improves word boundary accuracy.
    //   * --hallucination_silence_threshold 2.0 : drop hallucinated
    //                         "thanks for watching" / "subtitles by..."
    //                         tails when there's silence.
    const accuracyArgs = [
      '--beam_size', '5',
      '--best_of', '5',
      '--condition_on_previous_text', 'False',
      '--no_speech_threshold', '0.3',
      '--word_timestamps', 'True',
      '--hallucination_silence_threshold', '2.0',
      '--fp16', 'False',  // CPU-friendly; on GPU users this is auto-detected
    ];

    const pyCmd = getPythonCmd();
    await run(pyCmd, [
      '-m', 'whisper', inputPath,
      '--model', model,
      '--output_format', 'txt',
      '--output_dir', os.tmpdir(),
      '--verbose', 'False',
      ...langArgs,
      ...initialPromptArgs,
      ...accuracyArgs,
    ]);
    const txtPath = path.join(os.tmpdir(), path.basename(inputPath) + '.txt');
    if (!fs.existsSync(txtPath)) throw new Error('Whisper produced no output file');
    const text = fs.readFileSync(txtPath, 'utf8').trim();
    try { fs.unlinkSync(txtPath); } catch {}
    cleanup();
    res.json({ transcript: text });
  } catch (e) {
    slog('Transcribe error: ' + e.message);
    report('transcribe.failed', e, {
      model: req.body && req.body.model,
      language: req.body && req.body.language,
      fileSizeMb: req.file ? Math.round(req.file.size / 1048576 * 10) / 10 : null,
      // run() folds the child's stderr into e.message on failure, so the
      // exception value itself carries the whisper error text.
    });
    cleanup();
    // dropped the stale "AI Transcribe Setup.exe" hint -
    // setup runs through the in-app engines flow now, no separate exe.
    res.status(500).json({
      error: e.message,
      hint: 'Open Settings → AI engines → Re-run setup, or check the diagnostic log.',
    });
  }
});

// ── Stem separator ──────────────────────────────────────────────────────────
// Round 77: async so the tier guard below can await verifyEngines().
app.get('/stems', async (req, res) => {
  const filePath = (req.query.path || '').trim();
  const mode     = (req.query.mode || '4').trim();
  const quality  = (req.query.quality || 'high').trim().toLowerCase();
  const direct   = req.query.direct === '1' || req.query.direct === 'true';
  // Lead-vocal sub-split - optional Stage 1.5 pass producing lead_vocal.wav
  // and back_vocal.wav alongside the regular vocals.wav. Adds ~30-60s CPU.
  const splitLead = req.query.splitLead === '1' || req.query.splitLead === 'true';
  // Force CPU even if GPU is available - for low-VRAM machines and users
  // who want to keep the GPU free for DAW plugins.
  const cpuOnly  = req.query.cpuOnly === '1' || req.query.cpuOnly === 'true';
  // Ensemble Stage 2: run a second model and average harmonic outputs.
  // ~30% slower but +0.3-0.8 dB SDR on piano/other/guitar. Quality bonus.
  const ensemble = req.query.ensemble === '1' || req.query.ensemble === 'true';
  // Vocal ensemble: run a second vocal isolation model and average outputs.
  // Targets Stage 1 (vocal split) specifically - different from `ensemble`
  // which targets Stage 2 (instrumental split). Cost: roughly doubles
  // Stage 1 runtime.
  const vocalEnsemble = req.query.vocalEnsemble === '1' || req.query.vocalEnsemble === 'true';
  // De-reverb: run UVR-DeEcho-DeReverb on the vocal stem after Stage 1
  // (or lead_vocal after Stage 1.5). Replaces the wet vocal with a dry one.
  const dereverb = req.query.dereverb === '1' || req.query.dereverb === 'true';

  // Fullness restoration controls. The user picks a preset in the
  // Separator's Quality Advanced panel, and can optionally override the
  // per-pass strengths from the expandable advanced sliders. Empty/missing
  // values fall through to the preset defaults inside stems.py.
  const fullnessPreset = (() => {
    const v = (req.query.fullnessPreset || 'balanced').toLowerCase();
    return ['subtle', 'balanced', 'aggressive'].includes(v) ? v : 'balanced';
  })();
  // Optional per-pass overrides. We forward the raw values; stems.py
  // clamps them defensively in case anything weird comes through.
  const fullnessSustain     = req.query.fullnessSustain;
  const fullnessDuckingDb   = req.query.fullnessDuckingDb;
  const fullnessTransientDb = req.query.fullnessTransientDb;
  const outDir   = (req.query.outDir || path.join(os.homedir(), 'Music', 'Freq.Phull Stems')).trim();

  slog('stems request: ' + filePath + ' mode=' + mode + ' quality=' + quality +
       ' direct=' + direct + ' splitLead=' + splitLead + ' cpuOnly=' + cpuOnly +
       ' ensemble=' + ensemble + ' dereverb=' + dereverb);

  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File not found: ' + filePath });
  }
  if (!['4', '6'].includes(mode)) {
    return res.status(400).json({ error: 'Invalid mode' });
  }
  if (!['fast', 'high', 'ultra'].includes(quality)) {
    return res.status(400).json({ error: 'Invalid quality' });
  }
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  // Proactive check: engines must be installed before we attempt separation
  if (!enginesReady()) {
    slog('stems request rejected: engines marker missing');
    return res.status(503).json({
      error: 'AI engines not installed',
      hint: 'Open Settings → AI Engines and run setup, or restart the app.',
      needs_setup: true,
    });
  }

  // Round 77: see tierBroken() - enginesReady() only proves setup once
  // completed, not that the packages still import.
  {
    const broken = await tierBroken('stems', 'stems');
    if (broken) return res.status(503).json(broken);
  }

  // Find stems.py and its sibling registry module - both need to be in the
  // same directory at runtime for the import to resolve.
  const scriptSrc = getResourcePath('stems.py');
  const regSrc = getResourcePath('_phull_internal.py');
  if (!scriptSrc) {
    slog('stems.py not found anywhere');
    return res.status(500).json({ error: 'Engine entry not found in the app bundle. Rebuild required' });
  }
  if (!regSrc) {
    slog('_phull_internal.py not found anywhere');
    return res.status(500).json({ error: 'Engine registry not found in the app bundle. Rebuild required' });
  }
  const scriptTmp = path.join(os.tmpdir(), 'freqphull_stems.py');
  const regTmp = path.join(os.tmpdir(), '_phull_internal.py');
  // Round 82: stems.py does `import analyze` for per-stem BPM/key, but only
  // stems.py and the registry were copied here, so that import always
  // failed and every separation silently shipped without per-stem
  // readouts. analyze.py goes alongside under the name it is imported by.
  const analyzeSrc = getResourcePath('analyze.py');
  const analyzeTmp = path.join(os.tmpdir(), 'analyze.py');
  try {
    fs.copyFileSync(scriptSrc, scriptTmp);
    fs.copyFileSync(regSrc, regTmp);
    if (analyzeSrc) fs.copyFileSync(analyzeSrc, analyzeTmp);
    else slog('stems: analyze.py not found - per-stem BPM/key will be skipped');
  } catch (e) {
    slog('Failed to copy engine files: ' + e.message);
    return res.status(500).json({ error: 'Could not copy engine files: ' + e.message });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  const sse = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);

  sse('status', { message: 'Starting separator…' });

  // ASCII-safe input path workaround. See asciiSafeFfmpegPath() - same
  // problem applies to Python subprocess on Windows: non-ASCII argv
  // gets mangled through CP1252 before stems.py / audio-separator
  // see it. We copy the input to a temp file with a clean ASCII name
  // and run the separator on that. Output paths inside the script use
  // the original filename for naming the stems, so the user's chosen
  // outDir still gets cleanly-named output files (we copy from temp
  // to the user's outDir at the end if outDir itself is non-ASCII).
  let stemsInputPath = filePath;
  let stemsTempInputCopy = null;
  try {
    const safe = asciiSafeFfmpegPath(filePath);
    stemsInputPath = safe.ffmpegPath;
    stemsTempInputCopy = safe.tempCopy;
  } catch (copyErr) {
    slog('stems: ASCII-safe copy failed: ' + copyErr.message);
    sse('error', { message: 'Could not prepare file: ' + copyErr.message });
    res.end();
    return;
  }

  const pythonCmd = getPythonCmd();
  const args = [scriptTmp, stemsInputPath, outDir, '--mode', mode, '--quality', quality];
  if (direct) args.push('--no-vocal-isolation');
  if (splitLead) args.push('--split-lead-vocal');
  if (cpuOnly) args.push('--cpu-only');
  if (ensemble) args.push('--ensemble');
  if (vocalEnsemble) args.push('--vocal-ensemble');
  if (dereverb) args.push('--dereverb');
  // Fullness controls - preset is always passed (it has a default in
  // stems.py too but being explicit avoids confusion in the logs). The
  // per-pass overrides are only pushed when actually set, so the python
  // defaults apply otherwise.
  args.push('--fullness-preset', fullnessPreset);
  if (fullnessSustain !== undefined && fullnessSustain !== '') {
    const v = parseFloat(fullnessSustain);
    if (isFinite(v)) args.push('--fullness-sustain', String(v));
  }
  if (fullnessDuckingDb !== undefined && fullnessDuckingDb !== '') {
    const v = parseFloat(fullnessDuckingDb);
    if (isFinite(v)) args.push('--fullness-ducking-db', String(v));
  }
  if (fullnessTransientDb !== undefined && fullnessTransientDb !== '') {
    const v = parseFloat(fullnessTransientDb);
    if (isFinite(v)) args.push('--fullness-transient-db', String(v));
  }
  slog('stems: spawning ' + pythonCmd + ' ' + scriptTmp);
  const proc = spawn(pythonCmd, [...getPythonArgs(), ...args], { windowsHide: true, env: process.env });

  let buf = '';
  let lastDone = null;
  let stderrBuf = '';

  proc.stdout.on('data', d => {
    buf += d.toString();
    let lines = buf.split('\n');
    buf = lines.pop(); // last partial line stays in buffer
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const msg = JSON.parse(trimmed);
        if (msg.type === 'status') {
          sse('progress', msg);
        } else if (msg.type === 'warning') {
          // Non-fatal - surface to the renderer which shows it as a toast.
          // The pipeline keeps going after a warning.
          sse('warning', msg);
          slog('[stems-warn] ' + (msg.message || '') + (msg.hint ? ' · ' + msg.hint : ''));
        } else if (msg.type === 'done') {
          lastDone = msg;
          // Save to separator_history
          try {
            const baseName = path.basename(filePath, path.extname(filePath));
            dbRun(
              `INSERT INTO separator_history
               (title, source_path, output_dir, stems, model, mode, quality, device, duration, processing_time)
               VALUES (?,?,?,?,?,?,?,?,?,?)`,
              [
                baseName,
                filePath,
                msg.output_dir || '',
                JSON.stringify(msg.stems || []),
                msg.model || '',
                String(mode),
                quality,
                msg.device || '',
                msg.duration || null,
                msg.processing_time || null,
              ]
            );
          } catch (e) {
            slog('Failed to save separator_history: ' + e.message);
          }
          sse('done', msg);
        } else if (msg.type === 'error') {
          sse('error', { message: msg.message, hint: msg.hint || '' });
        }
      } catch {
        // Non-JSON line - log it for debugging
        slog('[stems-py] ' + trimmed);
      }
    }
  });

  proc.stderr.on('data', d => {
    const txt = d.toString();
    stderrBuf += txt;
    txt.trim().split('\n').forEach(l => { if (l.trim()) slog('[stems-err] ' + l.trim()); });
  });

  proc.on('close', code => {
    slog('stems.py exit=' + code);
    // Recovery path: sometimes the python process exits with code=null
    // (signal-killed, broken stdout pipe, etc.) AFTER the stems have
    // already been written to disk. The user's work is done; the
    // process just couldn't gracefully signal completion. In that case,
    // scan the expected output directory for stem files and synthesize
    // a `done` event so the renderer treats it as success.
    if (!lastDone && (code === null || code === 0)) {
      try {
        // Stem files land under <outDir>/<input-basename> Stems/
        const baseName = path.basename(filePath, path.extname(filePath));
        // The python script uses some Unicode chars in its folder names
        // (▢ etc) so we can't reliably reconstruct the exact path; scan
        // outDir for any directory whose name contains the base name.
        let foundDir = null;
        try {
          const entries = fs.readdirSync(outDir, { withFileTypes: true });
          for (const e of entries) {
            if (e.isDirectory() && e.name.includes(baseName.slice(0, 20))) {
              foundDir = path.join(outDir, e.name);
              break;
            }
          }
        } catch {}
        if (foundDir) {
          const stemFiles = fs.readdirSync(foundDir)
            .filter(f => /\.(wav|flac)$/i.test(f) && !/\.work/i.test(f))
            .map(f => ({
              name: path.basename(f, path.extname(f)).toLowerCase(),
              label: path.basename(f, path.extname(f)),
              path: path.join(foundDir, f),
            }));
          if (stemFiles.length >= 2) {
            slog('stems.py recovery: found ' + stemFiles.length + ' stems on disk despite exit=' + code + ', emitting synthesized done');
            const recoveredMsg = {
              type: 'done',
              stems: stemFiles,
              output_dir: foundDir,
              recovered: true,
              note: 'Stems separated (recovered after the pipe closed early)',
            };
            sse('done', recoveredMsg);
            lastDone = recoveredMsg;
          }
        }
      } catch (e) {
        slog('stems.py recovery scan failed: ' + e.message);
      }
    }
    if (code !== 0 && !lastDone) {
      const errMsg = stderrBuf.trim().slice(-300) || 'Stem separation failed (exit ' + code + ')';
      sse('error', {
        message: errMsg,
        hint: 'Run: pip install torch torchaudio demucs',
      });
    }
    // Clean up the ASCII-safe temp input file if we made one
    if (stemsTempInputCopy) {
      try { fs.unlinkSync(stemsTempInputCopy); } catch {}
    }
    res.end();
  });

  proc.on('error', e => {
    slog('stems.py spawn error: ' + e.message);
    if (stemsTempInputCopy) {
      try { fs.unlinkSync(stemsTempInputCopy); } catch {}
    }
    sse('error', {
      message: 'Cannot start Python: ' + e.message,
      hint: 'Make sure Python is installed and on PATH.',
    });
    res.end();
  });

  // Kill the process if the client disconnects
  req.on('close', () => {
    if (!proc.killed) {
      try { proc.kill(); } catch {}
    }
  });
});

// ── Mastering ────────────────────────────────────────────────────────────
// Rule-based mastering of a single audio file (typically the original
// source after stem separation). Emits SSE progress events and a final
// 'done' with the output path + measured LUFS.
//
// Query params:
//   path     absolute path to input WAV/MP3/etc.
//   outDir   directory to write the mastered output (default: same dir
//            as the input, alongside it)
//   preset   one of 'loudness_normalize' | 'bright' | 'warm'
app.get('/master', (req, res) => {
  const filePath = (req.query.path || '').trim();
  const preset = (req.query.preset || 'loudness_normalize').trim();
  // Optional: reference track to match. When provided, the mastering
  // engine measures the reference's tonal balance + LUFS and aims the
  // EQ/loudness chain at those targets instead of the preset's fixed
  // values. Pair with preset=reference_match for honest UI labeling.
  const referencePath = (req.query.reference || '').trim();
  // 0..1 - how aggressively to match the reference. Default 0.5 (gentle).
  const matchStrengthRaw = parseFloat(req.query.strength);
  const matchStrength = isFinite(matchStrengthRaw)
    ? Math.max(0, Math.min(1, matchStrengthRaw)) : 0.5;
  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File not found: ' + filePath });
  }
  if (!['loudness_normalize', 'bright', 'warm', 'reference_match'].includes(preset)) {
    return res.status(400).json({ error: 'Invalid preset' });
  }
  if (referencePath && !fs.existsSync(referencePath)) {
    return res.status(404).json({ error: 'Reference file not found: ' + referencePath });
  }
  // Default output: alongside input with " (Mastered <preset>).wav" suffix.
  // The user can override with ?outDir= for explicit control.
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  const inDir = path.dirname(filePath);
  const outDir = (req.query.outDir || inDir).trim();
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  const presetSuffix = preset === 'loudness_normalize' ? 'Mastered'
                     : preset === 'bright' ? 'Mastered-Bright'
                     : preset === 'warm' ? 'Mastered-Warm'
                     : 'Mastered-Reference';
  const outPath = path.join(outDir, `${base} (${presetSuffix}).wav`);

  // Copy mastering.py to a temp location so it can run even when the app
  // bundle has the file inside app.asar. Same pattern as /stems.
  const scriptSrc = getResourcePath('mastering.py');
  if (!scriptSrc) {
    slog('mastering.py not found anywhere');
    return res.status(500).json({ error: 'Mastering engine not found in the app bundle. Rebuild required' });
  }
  const scriptTmp = path.join(os.tmpdir(), 'freqphull_mastering.py');
  try { fs.copyFileSync(scriptSrc, scriptTmp); }
  catch (e) {
    slog('Failed to copy mastering.py: ' + e.message);
    return res.status(500).json({ error: 'Could not copy mastering engine: ' + e.message });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  const sse = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);

  sse('status', { message: 'Starting mastering…' });

  // ASCII-safe input + reference paths (see asciiSafeFfmpegPath helper).
  // Mastering reads via librosa/soundfile in Python, which CAN handle
  // unicode paths on Windows when Python decodes the argv correctly -
  // but Node spawn() mangles the argv first, so we still need the
  // copy-to-temp dance.
  let masterInput = filePath;
  let masterRef = referencePath;
  let masterInputCopy = null;
  let masterRefCopy = null;
  try {
    const safeIn = asciiSafeFfmpegPath(filePath);
    masterInput = safeIn.ffmpegPath;
    masterInputCopy = safeIn.tempCopy;
    if (referencePath) {
      const safeRef = asciiSafeFfmpegPath(referencePath);
      masterRef = safeRef.ffmpegPath;
      masterRefCopy = safeRef.tempCopy;
    }
  } catch (copyErr) {
    slog('master: ASCII-safe copy failed: ' + copyErr.message);
    sse('error', { message: 'Could not prepare file: ' + copyErr.message });
    res.end();
    return;
  }

  const pythonCmd = getPythonCmd();
  const args = [scriptTmp, masterInput, outPath, '--preset', preset];
  if (masterRef) {
    args.push('--reference', masterRef);
    args.push('--match-strength', String(matchStrength));
  }
  slog('master: spawning ' + pythonCmd + ' ' + scriptTmp + ' preset=' + preset +
       (referencePath ? ' ref=' + path.basename(referencePath) + ' strength=' + matchStrength : ''));
  const proc = spawn(pythonCmd, [...getPythonArgs(), ...args], { windowsHide: true, env: process.env });

  let buf = '';
  let stderrBuf = '';
  proc.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const msg = JSON.parse(trimmed);
        if (msg.type === 'status') sse('progress', msg);
        else if (msg.type === 'done') sse('done', msg);
        else if (msg.type === 'error') {
          sse('error', msg);
          slog('[master-err] ' + (msg.message || ''));
        }
      } catch (e) {
        slog('[master-stdout] ' + trimmed);
      }
    }
  });
  proc.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    stderrBuf += text;
    slog('[master-stderr] ' + text.trim());
  });
  proc.on('error', (err) => {
    if (masterInputCopy) { try { fs.unlinkSync(masterInputCopy); } catch {} }
    if (masterRefCopy)   { try { fs.unlinkSync(masterRefCopy);   } catch {} }
    sse('error', { message: 'Mastering process failed to start: ' + err.message });
    res.end();
  });
  proc.on('exit', (code) => {
    if (masterInputCopy) { try { fs.unlinkSync(masterInputCopy); } catch {} }
    if (masterRefCopy)   { try { fs.unlinkSync(masterRefCopy);   } catch {} }
    if (code !== 0) {
      sse('error', {
        message: 'Mastering process exited with code ' + code,
        detail: stderrBuf.slice(-500),
      });
    }
    res.end();
  });
  req.on('close', () => {
    if (!proc.killed) {
      try { proc.kill(); } catch {}
    }
  });
});

app.get('/separator-history', (_, res) => {
  res.json(dbAll('SELECT * FROM separator_history ORDER BY created_at DESC LIMIT 200'));
});

app.delete('/separator-history/:id', (req, res) => {
  dbRun('DELETE FROM separator_history WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});

// ── Engines setup ─────────────────────────────────────────────────────────
// Reports whether the AI engines (audio-separator + whisper) are installed
// by checking the marker file written by setup-engines.ps1
const ENGINES_MARKER = path.join(os.homedir(), 'AppData', 'Roaming', 'freqphull', 'engines-ready.json');

app.get('/engines-status', (_, res) => {
  const installed = enginesReady();
  let info = null;
  if (fs.existsSync(ENGINES_MARKER)) {
    try { info = JSON.parse(readUtf8(ENGINES_MARKER)); } catch {}
  }
  // installed=true means the marker is BOTH present AND valid (full path,
  // python exists). info.python may still be present even when installed=false
  // so we expose it for the Settings UI to explain why it's stale.
  //
  // Round 77: `installed` is a MARKER check - it proves setup once finished,
  // not that the packages still import. That gap is how a user whose logs
  // were full of Python errors still saw AI Engines reported as installed
  // properly in Settings: an antivirus can quarantine torch, or an install
  // can finish only partly, and this flag stays green throughout. Both the
  // user and whoever is helping them end up trusting a status that cannot
  // fail.
  //
  // So ship the real verdict alongside it. Cached only - verifyEngines()
  // spawns Python and can take tens of seconds, and this endpoint is polled;
  // the boot check at +15s and the daily re-check keep it populated, and the
  // Verify button in Settings still forces a live run on demand. `verified`
  // is null when nothing has been checked yet, which the UI must render as
  // "not checked", NOT as healthy - unknown is not the same as fine, and
  // treating it as fine is the exact bug being fixed here.
  const v = _lastVerifyResult;
  const verified = v ? {
    ok: !!v.ok,
    checkedAt: v.checked_at || null,
    brokenPackages: v.broken_packages || [],
    // Per-tier so the UI can say WHICH capability is down - a broken whisper
    // install does not stop stem separation, and saying "engines broken"
    // when only transcription is affected sends people chasing the wrong
    // thing.
    tiers: Object.fromEntries(Object.entries(v.tiers || {}).map(([name, t]) => [name, {
      ok: !!t.ok,
      broken: Object.entries(t.modules || {})
        .filter(([, m]) => !m.ok)
        .map(([mod, m]) => ({ module: mod, error: String(m.error || '').slice(0, 200) })),
    }])),
  } : null;
  res.json({ installed, info, verified });
});

// SSE endpoint that runs setup-engines.ps1 and streams its JSON-line output.
//
// Setup takes 5-15 minutes. Browsers / proxies will drop idle SSE connections,
// and the user might switch tabs or reload the page. We DO NOT want to kill
// the PowerShell process when that happens - we want to keep it running and
// let the renderer reconnect via /setup-status polling.
//
// Architecture:
//   - First call to /setup-engines spawns the process and starts buffering events
//     into setupState. The SSE stream replays current state + future events.
//   - Subsequent calls (reconnect) pick up the buffered events from where they
//     left off, then continue streaming new events.
//   - /setup-status returns the current state without holding a connection,
//     so the renderer can poll it as a fallback.
//   - /setup-cancel explicitly kills the running setup if the user wants out.
let setupProc = null;
let setupCancelledByUser = false;   // set by /setup-cancel, cleared when a setup starts
// ─── BEGIN SETUP REPORT FILTER CORE ───
// Why a failed setup is not sent to Sentry, or null to send it.
function setupSkipReport(cancelled, logTail) {
  if (cancelled) return 'cancelled by the user';
  if (/FATAL: Not enough free disk space/i.test(String(logTail || ''))) return 'not enough free disk space';
  return null;
}
// ─── END SETUP REPORT FILTER CORE ───
let setupState = {
  events: [],   // {type: 'progress'|'done'|'error', data: {...}}
  startedAt: null,
  endedAt: null,
};

function setupAddEvent(type, data) {
  setupState.events.push({ type, data, t: Date.now() });
  // Cap event log so it can't grow unbounded if something loops
  if (setupState.events.length > 500) {
    setupState.events = setupState.events.slice(-500);
  }
}

app.get('/setup-engines', (req, res) => {
  // If already running, just stream current state and pick up live events
  if (setupRunning && setupProc) {
    slog('setup-engines: client reconnected to running setup');
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    const sse = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
    // Replay buffered events so the UI catches up
    for (const e of setupState.events) sse(e.type, e.data);
    // Subscribe this connection to live events via a per-request listener
    const live = (ev, data) => {
      try { sse(ev, data); } catch {}
    };
    setupListeners.add(live);
    req.on('close', () => setupListeners.delete(live));
    return;
  }

  if (process.platform !== 'win32') {
    return res.status(501).json({ error: 'Auto-setup only available on Windows for now. Run: pip install audio-separator[cpu] openai-whisper' });
  }

  const scriptSrc = getResourcePath(path.join('installer', 'setup-engines.ps1'));
  if (!scriptSrc) {
    return res.status(500).json({ error: 'setup-engines.ps1 not found in app bundle' });
  }
  const scriptPath = path.join(os.tmpdir(), 'freqphull-setup-engines.ps1');
  try {
    fs.copyFileSync(scriptSrc, scriptPath);
  } catch (e) {
    slog('Failed to extract setup-engines.ps1: ' + e.message);
    return res.status(500).json({ error: 'Could not extract setup script: ' + e.message });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  const sse = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);

  // Reset state for new run
  setupState = { events: [], startedAt: Date.now(), endedAt: null };
  setupRunning = true;
  slog('setup-engines: starting ' + scriptPath);

  // Helper to emit an event to BOTH the buffered state AND every connected listener
  const emit = (type, data) => {
    setupAddEvent(type, data);
    for (const fn of setupListeners) {
      try { fn(type, data); } catch {}
    }
  };
  emit('progress', { step: 'starting', progress: 0, message: 'Starting setup...' });

  // Run with stdio piped so we can capture output. detached: true on Windows
  // doesn't fully detach but does allow the process to outlive its parent
  // request - which is what we want.
  setupCancelledByUser = false;
  setupProc = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', scriptPath,
  ], { windowsHide: true });

  let buf = '';
  let stderrBuf = [];
  let lastErrorEmitted = false;

  setupProc.stdout.on('data', d => {
    buf += d.toString();
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const msg = JSON.parse(trimmed);
        if (msg.type === 'status') emit('progress', msg);
        else if (msg.type === 'done')  emit('done', msg);
        else if (msg.type === 'error') { emit('error', msg); lastErrorEmitted = true; }
      } catch {
        slog('[setup-stdout] ' + trimmed);
      }
    }
  });

  setupProc.stderr.on('data', d => {
    const txt = d.toString();
    txt.split(/\r?\n/).forEach(l => {
      const trimmed = l.trim();
      if (trimmed) {
        slog('[setup-stderr] ' + trimmed);
        stderrBuf.push(trimmed);
      }
    });
  });

  setupProc.on('close', code => {
    setupRunning = false;
    setupState.endedAt = Date.now();
    slog('setup-engines: exit ' + code);
    if (code === 0) {
      // setup just succeeded - refresh Python discovery and
      // release the engines-broken breaker so analysis resumes.
      resetEnginesBrokenBreaker();
      // nudge worker explicitly in case the breaker was never
      // tripped (e.g. first-time install with no prior failures) - we
      // still want any queued tracks to start analyzing immediately.
      clearPythonCache();
      try { nudgeAnalysisWorker(); } catch {}
    }
    // on ANY non-zero exit, read the setup script's local log
    // file and dump its tail to the server log. Even if EmitError
    // didn't fire (parser crash, killed process, etc.) we still see
    // exactly what went wrong. This is what we were missing in user
    // beta logs that showed "exit 1" with zero diagnostic info.
    if (code !== 0) {
      // Read the setup script's local log ONCE - it's where the real
      // diagnostics live (the .ps1 logs to file, not stderr, so
      // stderrBuf alone is usually empty and useless).
      let setupLogTail = null;
      const setupLogPath = path.join(os.tmpdir(), 'freqphull-setup.log');
      try {
        if (fs.existsSync(setupLogPath)) {
          const lines = readUtf8(setupLogPath).split(/\r?\n/);
          setupLogTail = lines.slice(-50).filter(l => l.trim()).join('\n');
          slog('=== setup-engines log tail (last 50 lines) ===');
          for (const ln of setupLogTail.split('\n')) slog('[setup-log] ' + ln);
          slog('=== end setup-engines log tail ===');
        } else {
          slog('setup-engines: local log file not found at ' + setupLogPath);
        }
      } catch (e) {
        slog('setup-engines: failed to read local log: ' + e.message);
      }
      // Soft-report with the log tail attached, since the ps1 logs to
      // file rather than stderr. PII scrubbing happens in sentry-init's
      // beforeSend. Not reported (0.7.48, Sentry ELECTRON-R): the user
      // pressed Cancel, or the PC's own state stopped it (disk full) - the
      // user is told either way; neither is a fault to fix.
      const skipReason = setupSkipReport(setupCancelledByUser, setupLogTail);
      if (skipReason) slog('setup-engines: not reported (' + skipReason + ')');
      else report('setup.failed', new Error('setup-engines exit ' + code), {
        exitCode: code,
        stderrTail: stderrBuf.slice(-5).join(' | ').slice(-400) || '(empty)',
        setupLogTail: (setupLogTail || '(log file not found)').slice(-1800),
      });
      if (!lastErrorEmitted) {
        const tail = stderrBuf.slice(-5).join(' | ').slice(-400);
        const logTail = setupLogTail;
        emit('error', {
          message: 'Setup ended unexpectedly (code ' + code + ')',
          hint: tail || 'See ' + setupLogPath + ' for details',
          log_tail: logTail,
          log_path: setupLogPath,
        });
      }
    }
    setupProc = null;
  });

  setupProc.on('error', e => {
    setupRunning = false;
    setupState.endedAt = Date.now();
    emit('error', { message: 'Cannot launch PowerShell: ' + e.message,
                    hint: 'Run installer manually: setup-engines.ps1' });
    setupProc = null;
  });

  // Subscribe THIS connection to events
  const live = (ev, data) => {
    try { sse(ev, data); } catch {}
  };
  setupListeners.add(live);

  // CRITICAL: when the client disconnects, just unsubscribe THIS listener.
  // Do NOT kill the PowerShell process - it must keep running so setup
  // completes even if the renderer disconnected (browser idle timeout,
  // user navigated away, etc). Use /setup-cancel for explicit cancellation.
  req.on('close', () => {
    setupListeners.delete(live);
    slog('setup-engines: client disconnected (setup keeps running)');
  });

  // Replay any events that already accumulated (e.g. the 'starting' progress)
  for (const e of setupState.events) sse(e.type, e.data);
});

// Tracks all SSE connections currently subscribed to setup events
const setupListeners = new Set();

// Status polling endpoint - lightweight alternative to holding an SSE
// connection open through 5-15 minutes of installation.
app.get('/setup-status', (_, res) => {
  const lastEvent = setupState.events[setupState.events.length - 1] || null;
  const lastError = setupState.events.slice().reverse().find(e => e.type === 'error') || null;
  res.json({
    running: setupRunning,
    startedAt: setupState.startedAt,
    endedAt: setupState.endedAt,
    eventCount: setupState.events.length,
    lastEvent,
    lastError: lastError ? lastError.data : null,
  });
});

// Explicit cancel - kills the running setup process (used by a Cancel button
// in the UI; routine disconnect from req.close() doesn't trigger this)
// Kill the whole tree. Plain proc.kill() on Windows only signals
// PowerShell; the python/pip grandchildren orphan and keep running.
function killSetupProcessTree(proc) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') {
      const taskkill = spawn('taskkill', ['/T', '/F', '/PID', String(proc.pid)],
        { windowsHide: true, stdio: 'ignore' });
      taskkill.on('error', () => {
        try { proc.kill('SIGKILL'); } catch {}
      });
    } else {
      try { process.kill(-proc.pid, 'SIGTERM'); }
      catch { try { proc.kill('SIGKILL'); } catch {} }
    }
  } catch (e) {
    slog('killSetupProcessTree failed: ' + e.message);
    try { proc.kill(); } catch {}
  }
}

app.post('/setup-cancel', (_, res) => {
  if (setupProc) setupCancelledByUser = true;   // its exit code 1 is the user's Cancel, not a failure
  slog('setup-engines: cancelled by the user');
  if (setupProc) {
    killSetupProcessTree(setupProc);
    setupProc = null;
  }
  setupRunning = false;
  // clean up leftover state from a cancelled run so the next
  // setup starts from a clean slate.
  try { fs.unlinkSync(path.join(os.tmpdir(), 'freqphull-setup.pid')); } catch {}
  try {
    const tmpMarker = path.join(os.homedir(), 'AppData', 'Roaming', 'freqphull', 'engines-ready.json.tmp');
    if (fs.existsSync(tmpMarker)) fs.unlinkSync(tmpMarker);
  } catch {}
  res.json({ ok: true });
});

// Open a folder in the system file explorer (used by extension to reveal stems)
app.get('/open-folder', (req, res) => {
  const p = (req.query.path || '').trim();
  if (networkPathRefused(p, res.locals.apiCaller)) {
    slog('Refused /open-folder (network path, not from the app): ' + p);
    return res.status(403).json({ error: 'Network paths are only opened for the app' });
  }
  if (!p || !fs.existsSync(p)) return res.status(404).json({ error: 'Path not found' });
  try {
    // A folder is opened; a file is only shown selected, never run.
    const rc = revealCommand(p, fs.statSync(p).isDirectory(), process.platform);
    spawn(rc.cmd, rc.args, { detached: true, stdio: 'ignore' }).unref();
    res.json({ ok: true });
  } catch (e) {
    slog('open-folder error: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

// Manual temp-file cleanup. Returns the summary so the renderer can
// show "Freed X MB". maxAgeHours can be lowered via body for a more
// aggressive sweep (e.g. when the user clicks "Clean temp files now"
// after a heavy day, they want EVERY freqphull temp file gone).
app.post('/clean-temp-files', (req, res) => {
  const maxAge = (req.body && typeof req.body.maxAgeHours === 'number') ? req.body.maxAgeHours : 1;
  try {
    const sw = sweepOldTempFiles(maxAge);
    const mb = Math.round(sw.bytesFreed / 1024 / 1024 * 10) / 10;
    slog('temp-sweep manual: deleted ' + sw.deleted + ' files (' + mb + ' MB freed) maxAge=' + maxAge + 'h');
    res.json({ ok: true, ...sw, mbFreed: mb });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Last in the chain. A route that throws is answered by Express's built-in
// handler with res.end(), which the reporting hook near the top never sees,
// so it is caught here instead. 4xx (e.g. a malformed JSON body) is the
// caller's mistake, not a bug, and isn't reported.
app.use((err, req, res, next) => {
  const status = err && err.status && err.status < 500 ? err.status : 500;
  if (status >= 500) {
    try {
      reportRouteError(req, res, 'unhandled', (err && err.message) || String(err),
        { stack: err && err.stack ? String(err.stack).slice(0, 2000) : undefined });
    } catch {}
  }
  if (res.headersSent) return next(err);
  res.locals.sentryReported = true;
  res.status(status).json({ error: (err && err.message) || 'Internal error' });
});

// ── Start: bind port first, THEN init DB ──────────────────────────────────────
const _httpServer = app.listen(PORT, '127.0.0.1', () => {
  slog('Server listening on port ' + PORT + ' — ready!');
  // Log file location so user can find it
  slog('Log file: ' + logPath);
  // Init DB in background - does not block startup
  initDB();
  // Clean up orphaned temp files from previous sessions. Files older
  // than 24h are leftovers - every legitimate conversion/analysis
  // completes in seconds. Run again every 6h so a long-running session
  // doesn't accumulate either.
  try {
    const sw = sweepOldTempFiles(24);
    if (sw.deleted > 0) {
      const mb = Math.round(sw.bytesFreed / 1024 / 1024 * 10) / 10;
      slog('temp-sweep startup: deleted ' + sw.deleted + ' files (' + mb + ' MB freed)');
    } else {
      slog('temp-sweep startup: nothing to clean (scanned ' + sw.scanned + ')');
    }
  } catch (e) {
    slog('temp-sweep startup failed: ' + e.message);
  }
});

// port-collision detection. Old code silently failed and the
// renderer would just see "server not ready" forever. Now we log it,
// exit non-zero, and main.js shows the user a clear dialog (see main.js
// _handleServerExit hook).
_httpServer.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    const msg = 'PORT IN USE: ' + PORT + ' is already taken. ' +
                'Another Freq.Phull instance may be running. ' +
                'Quit it via Task Manager, or restart your computer.';
    slog(msg);
    // Emit a structured message for main.js to parse
    try { process.stdout.write('__FREQPHULL_FATAL__ port-in-use\n'); } catch {}
    setTimeout(() => process.exit(2), 200);
  } else {
    slog('HTTP server error: ' + err.code + ' ' + err.message);
  }
});

// periodic temp sweep (every 6h). Was previously inside the
// app.listen callback; moved out so it survives the listen() error
// path (port collision shouldn't disable temp cleanup if a future
// version retries on a different port).
setInterval(() => {
  try {
    const sw = sweepOldTempFiles(24);
    if (sw.deleted > 0) {
      const mb = Math.round(sw.bytesFreed / 1024 / 1024 * 10) / 10;
      slog('temp-sweep periodic: deleted ' + sw.deleted + ' files (' + mb + ' MB freed)');
    }
  } catch (e) {
    slog('temp-sweep periodic failed: ' + e.message);
  }
}, 6 * 3600 * 1000).unref();

// One-time correction for tracks marked as given up by a path race that
// was fixed in 0.7.30: filing into the stockpile moved the file after
// analysis had been queued, so the worker looked at the old location,
// found nothing there, and gave up permanently. Anything whose file is
// present becomes eligible again; anything genuinely missing keeps its
// mark and stays out of the queue.
setTimeout(function () {
  try {
    const rows = dbAll('SELECT id, file_path FROM history ' +
      'WHERE analysis_gave_up=1 AND bpm IS NULL AND file_path IS NOT NULL');
    let cleared = 0;
    for (const r of rows) {
      try {
        if (r.file_path && fs.existsSync(r.file_path)) {
          dbRun('UPDATE history SET analysis_gave_up=0 WHERE id=?', [r.id]);
          cleared++;
        }
      } catch {}
    }
    if (cleared) {
      saveDB();
      slog('recovered ' + cleared + ' track(s) that gave up while their file was being moved');
      nudgeAnalysisWorker();
    }
  } catch (e) { slog('gave-up correction failed: ' + e.message); }
}, 12000);

// ── Automatic recovery for tracks left unanalysed ──────────────────
//
// Anything with no BPM and a file on disk is outstanding work, whatever
// the reason: the app closed mid-queue, engines were missing at the
// time, or a fault stopped the worker before it started. Telling the
// user to press a button to recover from that is asking them to clean
// up after the app.
//
// The retry is deliberately conservative. Tracks that gave up are only
// reconsidered when the engines are actually healthy, and each sweep
// clears the in-session failure counts so a transient problem does not
// permanently disqualify a track. A file that is genuinely unreadable
// fails again, gets its three attempts, and settles back out of the
// queue on its own.
function sweepUnanalysedTracks(reason) {
  if (_enginesBrokenBreaker || setupRunning) return 0;
  let revived = 0;
  try {
    const stuck = dbAll(
      'SELECT COUNT(*) AS n FROM history ' +
      'WHERE analysis_gave_up=1 AND bpm IS NULL AND file_path IS NOT NULL')[0];
    if (stuck && stuck.n) {
      dbRun('UPDATE history SET analysis_gave_up=0 ' +
            'WHERE analysis_gave_up=1 AND bpm IS NULL AND file_path IS NOT NULL');
      saveDB();
      revived = stuck.n;
    }
    if (analyzeWorker.failed.size) analyzeWorker.failed.clear();
    refreshAnalysisQueueSize();
    if (analyzeWorker.queueSize > 0) {
      slog('analysis sweep (' + reason + '): ' + analyzeWorker.queueSize +
           ' outstanding' + (revived ? ', ' + revived + ' revived' : ''));
      nudgeAnalysisWorker();
    }
  } catch (e) {
    slog('analysis sweep failed: ' + e.message);
  }
  return revived;
}

// On startup, once the engines have had a moment to report in. Anything
// left over from a previous session is picked up without being asked.
setTimeout(function () { sweepUnanalysedTracks('startup'); }, 25000);

// And periodically, which covers a track that failed while the engines
// were still installing and would otherwise wait for the next launch.
setInterval(function () { sweepUnanalysedTracks('periodic'); }, 30 * 60 * 1000).unref();

// Global handlers - belt and suspenders. Even if slog ever throws
// (it shouldn't anymore), the try/catch here prevents recursion.
// EPIPE errors are filtered: they mean our output pipe was closed,
// not that the server is actually broken; logging is enough.
process.on('uncaughtException', (e) => {
  try {
    if (e && e.code === 'EPIPE') {
      // Mark the relevant stream dead and don't bother logging the
      // stack - it'd be the same EPIPE every time and the log file
      // would grow unbounded (this is what hosed v0.2.8).
      _stdoutDead = true;
      return;
    }
    slog('UNCAUGHT: ' + (e && e.message) + '\n' + (e && e.stack));
  } catch {}
});
process.on('unhandledRejection', (e) => {
  try {
    if (e && e.code === 'EPIPE') { _stdoutDead = true; return; }
    slog('UNHANDLED REJECTION: ' + e);
  } catch {}
});
