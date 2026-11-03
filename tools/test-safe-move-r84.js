// Round 84 (Sentry ELECTRON-B / ELECTRON-C): "This file could not be decoded".
//
// Measured on the developer's PC: 21 WAVs in the Stockpile (D:) are entirely
// zeros - right size, no RIFF header, not one non-zero byte. The logs show
// all 21 moved C: -> D: as "Moved (copy)" in one batch, 2026-05-25
// 00:44:12-34; 22 s later the next moves failed with "ENOSPC: no space left
// on device". Windows accepted those last copies into its write cache,
// copyFileSync returned, the app deleted the originals, and the data never
// reached the full disk.
//
// Every copy-then-delete in server.js now goes through copyThenDeleteVerified:
// free space checked first, the copy fsync'd (a delayed write failure
// surfaces there), size and first/last 64 KB compared - and only then the
// original deleted. Any failure keeps the original and removes the copy.
//
// Run:  node tools/test-safe-move-r84.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name + (detail ? '  (' + detail + ')' : ''));
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}
const s = src.indexOf('// ─── BEGIN SAFE MOVE CORE ───'), e = src.indexOf('// ─── END SAFE MOVE CORE ───');
if (s < 0 || e < 0) throw new Error('SAFE MOVE CORE markers not found');
const sb = { fs, path, Buffer, Math, Number, Error };
vm.createContext(sb);
vm.runInContext(src.slice(s, e) + '\nthis.move = copyThenDeleteVerified;', sb);
const move = sb.move;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-safemove-'));
const audio = (name, mb) => {
  const p = path.join(dir, name);
  const b = Buffer.alloc(mb * 1048576);
  b.write('RIFF', 0, 'latin1');
  for (let i = 4; i < b.length; i += 4093) b[i] = (i * 31) & 0xff;
  fs.writeFileSync(p, b);
  return p;
};
const wiped = (p) => { const b = fs.readFileSync(p); for (const x of b) if (x) return false; return true; };
const tryMove = (fn) => { try { fn(); return null; } catch (err) { return err; } };

// 1. Normal move: copied, verified, original removed.
{
  const a = audio('a.wav', 2), d = path.join(dir, 'a-moved.wav');
  const before = fs.readFileSync(a);
  const err = tryMove(() => move(a, d));
  check('a normal move works: copy identical, original removed', !err && !fs.existsSync(a) && fs.readFileSync(d).equals(before), err && err.message);
}

// The May failure: the copy "succeeds" but the data that lands is zeros.
const zeroCopyFs = Object.assign({}, fs, {
  copyFileSync: (from, to) => { fs.writeFileSync(to, Buffer.alloc(fs.statSync(from).size)); },
});
{
  // Gate: the old code - copy, then delete - loses the file.
  const a = audio('gate.wav', 1), d = path.join(dir, 'gate-moved.wav');
  zeroCopyFs.copyFileSync(a, d); fs.unlinkSync(a);   // the old fallback, step for step
  check('gate: the old copy-then-delete leaves only zeros (original gone)', !fs.existsSync(a) && wiped(d));
}
{
  const a = audio('b.wav', 1), d = path.join(dir, 'b-moved.wav');
  const before = fs.readFileSync(a);
  const err = tryMove(() => move(a, d, zeroCopyFs));
  check('the May case: a copy that comes out as zeros is caught, original kept', !!err && fs.existsSync(a) && fs.readFileSync(a).equals(before), err && err.message);
  check('...and the bad copy is removed', !fs.existsSync(d));
}

// Disk full surfaces at flush time (delayed write failure).
{
  const a = audio('c.wav', 1), d = path.join(dir, 'c-moved.wav');
  const fullOnFlush = Object.assign({}, fs, { fsyncSync: () => { const er = new Error('ENOSPC: no space left on device, fsync'); er.code = 'ENOSPC'; throw er; } });
  const err = tryMove(() => move(a, d, fullOnFlush));
  check('disk full when flushing: original kept, copy removed, ENOSPC reported', !!err && err.code === 'ENOSPC' && fs.existsSync(a) && !fs.existsSync(d), err && err.message);
}

// Not enough room: refused before anything is written.
{
  const a = audio('d.wav', 3), d = path.join(dir, 'd-moved.wav');
  let copied = false;
  const nearlyFull = Object.assign({}, fs, {
    statfsSync: () => ({ bavail: 10, bsize: 1048576 }),   // 10 MB free
    copyFileSync: (...x) => { copied = true; return fs.copyFileSync(...x); },
  });
  const err = tryMove(() => move(a, d, nearlyFull));
  check('not enough free space: refused before copying, original kept', !!err && err.code === 'ENOSPC' && !copied && fs.existsSync(a) && !fs.existsSync(d), err && err.message);
}

// A truncated copy (size differs).
{
  const a = audio('e.wav', 1), d = path.join(dir, 'e-moved.wav');
  const truncating = Object.assign({}, fs, { copyFileSync: (from, to) => { fs.writeFileSync(to, fs.readFileSync(from).subarray(0, 1000)); } });
  const err = tryMove(() => move(a, d, truncating));
  check('a truncated copy is caught, original kept', !!err && fs.existsSync(a) && !fs.existsSync(d));
}

// Free space is readable on this machine (the check is not silently skipped).
{
  let ok = false, free = null;
  try { const st = fs.statfsSync(os.tmpdir()); free = Number(st.bavail) * Number(st.bsize); ok = free > 0; } catch {}
  check('free space can be read here (statfsSync)', ok, free != null ? Math.round(free / 1073741824) + ' GB free' : 'unavailable');
}

// Wiring: no copy-then-delete left outside the helper.
const outside = src.slice(0, s) + src.slice(e);
check('no copyFileSync followed by unlinkSync of the source anywhere else',
  !/copyFileSync\(([^,]+),[^)]*\);\s*(try \{ )?fs\.unlinkSync\(\1\)/.test(outside));
check('the five move paths use the verified copy', (outside.match(/copyThenDeleteVerified\(/g) || []).length === 5);

try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
console.log(fails ? '\n' + fails + ' FAILED' : '\nall safe-move checks passed');
process.exit(fails ? 1 : 0);
