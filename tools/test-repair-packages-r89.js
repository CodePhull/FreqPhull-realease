// 0.7.49, Sentry ELECTRON-11 ("repair exit 1", 0.7.45, one user) and
// ELECTRON-10 (the same failure's red notice, reported a second time).
//
// The startup check found numpy/scipy/scikit-learn broken (numpy binary
// mismatch) and asked setup-engines.ps1 -Repair to reinstall them. The
// server passes the list joined with commas; the script split it at EVERY
// comma, so "numpy>=1.24,<2.1" became "numpy>=1.24" and "<2.1". pip refuses
// "<2.1" ("Invalid requirement"), both attempts failed within 6 s, and every
// numpy repair failed the same way. The report showed the split list:
// "Repair failed for: scikit-learn>=1.3, numpy>=1.24, <2.1, scipy>=1.10".
//
// Runs the real thing: the script's own param block and split line, run by
// the real PowerShell, spawned the way server.js spawns it, with the real
// package strings from verify_engines.py; then every piece through pip's
// own requirement parser. Gate: the old split reproduces the Sentry list.
//
// Run:  node tools/test-repair-packages-r89.js
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const ps1 = fs.readFileSync(path.join(ROOT, 'installer', 'setup-engines.ps1'), 'utf8');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'renderer', 'app.js'), 'utf8');
const verify = fs.readFileSync(path.join(ROOT, 'verify_engines.py'), 'utf8');
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name + (detail ? '  (' + detail + ')' : ''));
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}

// The package strings the app really sends (verify_engines.py).
const NUMERIC = JSON.parse((verify.match(/^NUMERIC_STACK = (\[[^\]]*\])/m) || [])[1] || '[]');
const ALL = [...new Set([...verify.matchAll(/"([a-z][a-z0-9_-]*[<>=!~][^"]*)"/gi)].map((m) => m[1]))];
check('the package strings are read from verify_engines.py (' + ALL.length + ', numpy has a range with a comma)',
  NUMERIC.length === 3 && NUMERIC.includes('numpy>=1.24,<2.1') && ALL.includes('numpy>=1.24,<2.1'), ALL.join(' '));
check('server.js passes them joined with commas, as one -Packages argument', /'-Repair', '-Packages', brokenPackages\.join\(','\)\]/.test(server));

const paramBlock = (ps1.match(/^param\([\s\S]*?^\)/m) || [''])[0];
const splitLine = (ps1.match(/^\s*\$pkgList = @\(\$Packages -split [^\n]+$/m) || [''])[0].trim();
check('found the script\'s param block and split line', /\$Packages/.test(paramBlock) && /\$pkgList/.test(splitLine), splitLine);

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-pkgs-'));
function runSplit(line, joined) {
  const f = path.join(work, 'split-' + Math.random().toString(36).slice(2) + '.ps1');
  fs.writeFileSync(f, paramBlock + '\n' + line + '\n$pkgList | ConvertTo-Json -Compress\n');
  // Same executable and argument shape as attemptEngineRepair().
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', f, '-Repair', '-Packages', joined], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  try { const v = JSON.parse(String(r.stdout).trim()); return Array.isArray(v) ? v : [v]; } catch { return null; }
}
const hasPs = process.platform === 'win32' && spawnSync('powershell', ['-NoProfile', '-Command', '1'], { windowsHide: true }).status === 0;
let pieces = null;
try {
  if (!hasPs) console.log('  skip PowerShell checks: powershell not available');
  else {
    const joined = NUMERIC.join(',');
    const old = runSplit('$pkgList = @($Packages -split "," | ForEach-Object { $_.Trim() } | Where-Object { $_ })', joined);
    check('gate: the old split reproduces the Sentry list (4 pieces, "<2.1" on its own)',
      JSON.stringify(old) === JSON.stringify(['numpy>=1.24', '<2.1', 'scipy>=1.10', 'scikit-learn>=1.3']), JSON.stringify(old));
    pieces = runSplit(splitLine, joined);
    check('the numeric stack arrives as the 3 requirements the app sent', JSON.stringify(pieces) === JSON.stringify(NUMERIC), JSON.stringify(pieces));
    const all = runSplit(splitLine, ALL.join(','));
    check('every package string in verify_engines.py arrives whole (' + ALL.length + ')', JSON.stringify(all) === JSON.stringify(ALL), JSON.stringify(all));
    const one = runSplit(splitLine, 'soundfile>=0.12');
    check('a single package still works', JSON.stringify(one) === '["soundfile>=0.12"]', JSON.stringify(one));
    const spaced = runSplit(splitLine, 'scipy>=1.10, numpy>=1.24,<2.1 ,torch');
    check('spaces around commas are fine', JSON.stringify(spaced) === '["scipy>=1.10","numpy>=1.24,<2.1","torch"]', JSON.stringify(spaced));
  }

  // pip's own parser: what pip accepts as a requirement.
  const py = [process.env.FREQPHULL_TEST_PYTHON, 'python'].filter(Boolean)
    .find((c) => spawnSync(c, ['-c', 'import pip'], { windowsHide: true }).status === 0);
  if (!py) console.log('  skip pip checks: no Python with pip');
  else {
    const parse = (reqs) => {
      const r = spawnSync(py, ['-I', '-c', 'import sys,json\nfrom pip._vendor.packaging.requirements import Requirement\nout=[]\nfor s in json.loads(sys.argv[1]):\n    try:\n        Requirement(s); out.append(True)\n    except Exception:\n        out.append(False)\nprint(json.dumps(out))', JSON.stringify(reqs)], { encoding: 'utf8', windowsHide: true });
      try { return JSON.parse(String(r.stdout).trim()); } catch { return null; }
    };
    const bad = parse(['numpy>=1.24', '<2.1']);
    check('gate: pip rejects "<2.1" as a requirement (the cause of exit 1)', JSON.stringify(bad) === '[true,false]', JSON.stringify(bad));
    const good = parse(pieces || ALL);
    check('pip accepts every piece the fixed split produces', Array.isArray(good) && good.length > 0 && good.every(Boolean), JSON.stringify(good));
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

// Evidence next time, and no double report.
check('a failed repair keeps pip\'s output (the script\'s log_tail) and sends it with the report',
  /sawLogTail = String\(ev\.log_tail \|\| ''\)/.test(server) && /pip_tail: pipLines\.join\('\\n'\)/.test(server) && /for \(const l of pipLines\) slog\(/.test(server));
check('the repair output is read in whole lines (an event split across two chunks is not lost)',
  /const lines = \(partial \+ String\(d\)\)\.split\('\\n'\);\s*partial = lines\.pop\(\);/.test(server) && /JSON\.parse\(partial\.trim\(\)\)/.test(server));
check('the engine-repair-failed notice is a warning, so it is not reported a second time (ELECTRON-10)',
  /showAppNotification\(t\('selfHealFailed'\), 'warn',/.test(app) && !/showAppNotification\(t\('selfHealFailed'\), 'err',/.test(app));

console.log(fails ? '\n' + fails + ' FAILED' : '\nall repair-package checks passed');
process.exitCode = fails ? 1 : 0;
