#!/usr/bin/env python3
"""
Round 84: the relative-minor second opinion in analyze.py's key finder.

On 653 library beats with a producer-stated key the detector was 51.0% exact,
and its biggest mistake was answering a MAJOR key for a minor beat. The fix
(KEY RELATIVE MINOR CORE) re-scores only MAJOR answers against a minor
profile learned from those beats and its major counterpart, and switches to
the minor when the minor clearly wins. This guards:
  1. the code is inside the CORE markers and wired into detect_key();
  2. a minor answer is never touched, a missing chroma changes nothing;
  3. synthetic MINOR progressions answered as their relative major are put
     back on the right minor key;
  4. synthetic MAJOR progressions answered correctly stay major;
  5. sanity gate: with the margin forced to -1 (always switch) the same
     majors DO get switched - so check 4 can actually see a failure;
  6. end to end: detect_key() on a minor progression returns the minor key
     with the replaced major still listed right behind it when it switched.

Run with: python3 tools/test-key-relative-r84.py
"""
import sys, os
for _s in (sys.stdout, sys.stderr):
    try: _s.reconfigure(encoding='utf-8', errors='replace')
    except Exception: pass
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..'))
import warnings; warnings.filterwarnings('ignore')
import numpy as np
import analyze as A

fails = 0
def check(ok, msg):
    global fails
    print(('  ok   ' if ok else '  FAIL ') + msg)
    if not ok: fails += 1

# 1. static wiring
src = open(os.path.join(HERE, '..', 'analyze.py'), encoding='utf-8').read()
b = src.find('# ─── BEGIN KEY RELATIVE MINOR CORE'); e = src.find('# ─── END KEY RELATIVE MINOR CORE')
core = src[b:e] if 0 <= b < e else ''
check(all(f'def {n}(' in core for n in ('harmonic_band_chroma', 'learned_key_scores', 'relative_minor_check', 'key_ranker_scores', 'key_ranker_check')),
      'the helpers live inside the KEY RELATIVE MINOR CORE markers')
check(len(A.KEY_RANKER_W) == 25 and A.KEY_MAJOR_VETO == 3.0, 'the trained scorer ships 25 weights and the measured veto (3.0)')
dk = src[src.find('def detect_key('):]
dk = dk[:dk.find('\ndef ')]
check('v24=harmonic_band_chroma(mono,sr)' in dk and 'rk,rm,flipped=relative_minor_check(best_k,best_m,v24)' in dk and 'fk,fm,moved=key_ranker_check(rk,rm,v24)' in dk,
      'detect_key() runs both second opinions on its own answer (chroma computed once)')
check('key_before' in dk and 'top3=[_cand(best_k' in dk, "detect_key() keeps the detector's own answer in the candidates")

# 2. unit behaviour
v = np.abs(np.random.default_rng(0).standard_normal(24))
check(A.relative_minor_check('A', 'minor', v) == ('A', 'minor', False), 'a minor answer is never changed')
check(A.relative_minor_check('C', 'major', None) == ('C', 'major', False), 'no chroma -> answer unchanged')
check(A.key_ranker_check('A', 'minor', None) == ('A', 'minor', False) and A.key_ranker_check('H', 'minor', v) == ('H', 'minor', False),
      'the scorer leaves a missing chroma or an unknown key alone')
check(A.key_ranker_check('C', 'major', v, veto=1e9) == ('C', 'major', False), 'an unvetoable major answer is kept as it is (root included)')
check(abs(A.KEY_LEARNED_MAJOR[4] - A.KEY_LEARNED_MINOR[3]) < 1e-12 and abs(A.KEY_LEARNED_MAJOR[9] - A.KEY_LEARNED_MINOR[8]) < 1e-12,
      'the major profile is the minor one moved to major (b3->3, b6->6)')

# synthetic progressions (44.1 kHz, as the app analyses)
SR = 44100
def tone(f, n, rng):
    t = np.arange(n) / SR
    x = sum((0.6 ** (h - 1)) * np.sin(2 * np.pi * f * h * t + rng.uniform(0, 6)) for h in range(1, 7))
    return x * np.minimum(1, np.minimum(t / 0.02, (n / SR - t) / 0.05))
hz = lambda m: 440 * 2 ** ((m - 69) / 12)
def render(root, prog, rng, drums, reps=4):
    bar = int(SR * 2.0); out = []
    for _ in range(reps):
        for ch in prog:
            seg = np.zeros(bar)
            for iv in ch: seg += tone(hz(60 + root + iv), bar, rng) * 0.3
            seg += tone(hz(36 + root + ch[0]), bar, rng) * 0.6
            if drums:
                for k4 in range(4):
                    k = int(k4 * bar / 4); n = int(0.12 * SR); tt = np.arange(n) / SR
                    seg[k:k + n] += 0.8 * np.sin(2 * np.pi * 55 * tt) * np.exp(-tt * 30)
                    seg[k + bar // 8:k + bar // 8 + n // 3] += 0.3 * rng.standard_normal(n // 3) * np.exp(-tt[:n // 3] * 60)
            out.append(seg)
    x = np.concatenate(out); return x / np.max(np.abs(x))
# Not i-VI-III-VII: played evenly it is the SAME four chords as the major
# I-V-vi-IV loop (just started elsewhere), so it has no single right answer -
# the first draft of this test asked for one and failed 0/6 for that reason.
MIN_PROGS = [[(0, 3, 7), (5, 8, 12), (7, 10, 14), (0, 3, 7)],                      # i iv v i
             [(0, 3, 7), (5, 8, 12), (0, 3, 7), (7, 11, 14)]]                      # i iv i V
MAJ_PROGS = [[(0, 4, 7), (5, 9, 12), (7, 11, 14), (0, 4, 7)],                      # I IV V I
             [(0, 4, 7), (7, 11, 14), (9, 12, 16), (5, 9, 12)]]                    # I V vi IV
N = A.NOTES
rng = np.random.default_rng(84)
minor_ok = 0; nmin = 0; minor_cases = []
for root in range(0, 12, 2):
    for p in MIN_PROGS:
        x = render(root, p, rng, drums=bool(root % 4))
        v24 = A.harmonic_band_chroma(x, SR); minor_cases.append((root, x)); nmin += 1
        for wrong in (N[(root + 3) % 12], N[root]):                        # relative major, parallel major
            k, m, _ = A.relative_minor_check(wrong, 'major', v24)
            minor_ok += (k == N[root] and m == 'minor')
check(minor_ok >= 2 * nmin - 2, f'3. minor progressions answered as relative/parallel major are put back on the minor key ({minor_ok}/{2 * nmin}, need {2 * nmin - 2})')

# 3b. the trained scorer: a minor answer a fifth off is put on the right
# root; a right one stays. Bars set before the first run: at most 2 misses each.
fixed = 0; stayed = 0; nf = 0
for root, x in minor_cases:
    v24 = A.harmonic_band_chroma(x, SR)
    for d in (5, 7):
        nf += 1
        k, m, _ = A.key_ranker_check(N[(root + d) % 12], 'minor', v24)
        fixed += (k == N[root] and m == 'minor')
    stayed += A.key_ranker_check(N[root], 'minor', v24) == (N[root], 'minor', False)
check(fixed >= nf - 2, f'3b. minor progressions answered a fifth off (up or down) get the right root ({fixed}/{nf}, need {nf - 2})')
check(stayed >= len(minor_cases) - 2, f'3c. a correct minor answer stays ({stayed}/{len(minor_cases)}, need {len(minor_cases) - 2})')

kept = 0; forced = 0; nmaj = 0; rk_kept = 0; rk_forced = 0
for root in range(1, 12, 2):
    for p in MAJ_PROGS:
        x = render(root, p, rng, drums=bool(root % 3)); v24 = A.harmonic_band_chroma(x, SR); nmaj += 1
        kept += A.relative_minor_check(N[root], 'major', v24) == (N[root], 'major', False)
        forced += A.relative_minor_check(N[root], 'major', v24, margin=-1.0)[2]
        rk_kept += A.key_ranker_check(N[root], 'major', v24) == (N[root], 'major', False)
        rk_forced += A.key_ranker_check(N[root], 'major', v24, veto=-100.0)[2]
check(kept >= nmaj - 2, f'4. correct major answers stay major ({kept}/{nmaj}, need {nmaj - 2})')
check(forced >= nmaj - 1, f'5. sanity gate: forcing the margin to -1 does switch them ({forced}/{nmaj}) - check 4 can fail')
check(rk_kept >= nmaj - 3, f'4b. the scorer does not veto correct majors ({rk_kept}/{nmaj}, need {nmaj - 3})')
check(rk_forced >= nmaj - 1, f'5b. sanity gate: veto -100 does veto them ({rk_forced}/{nmaj}) - check 4b can fail')

# 6. end to end
root, x = minor_cases[2]
r = A.detect_key(x, SR)
check((r[0], r[1]) == (N[root], 'minor'), f'6. detect_key() on {N[root]} minor (i-iv-v-i) -> {r[0]} {r[1]}')
# Force a switch on a major track to see the candidate list it produces.
xm = render(5, MAJ_PROGS[0], np.random.default_rng(5), drums=True)
before = A.detect_key(xm, SR)[:2]
real = A.relative_minor_check
A.relative_minor_check = lambda k, m, v, margin=None: (N[(N.index(k) + 9) % 12], 'minor', True) if m == 'major' else (k, m, False)
try: r = A.detect_key(xm, SR)
finally: A.relative_minor_check = real
cands = [(c['key'], c['mode']) for c in r[3]]
check(before[1] == 'major' and cands[0] == (r[0], r[1]) and cands[1] == tuple(before),
      f'   after a switch the answer leads and the replaced major is next: {tuple(before)} -> {cands}')

print(f'\n{"✓ all key second-opinion checks pass" if not fails else f"✗ {fails} key second-opinion check(s) failed"}')
sys.exit(1 if fails else 0)
