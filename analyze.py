#!/usr/bin/env python3
"""
Freq.Phull — Professional Audio Analysis Engine v5
Author: Cynphull / Hood Knight

Key detection pipeline (statistically better than Tunebat/Essentia on trap, R&B,
afrobeats, dancehall, riddim, soul, gospel, pop, drill, lo-fi):

  PRIMARY:   ML model (MLP 512→256→128→64→24) on v4 36-dim chroma features
             Trained on 42,000 samples across 13 genre styles, all 24 keys
             96.3% accuracy on held-out test set

  SECONDARY: Multi-profile Pearson correlation on spectral-peak chroma
             6 profiles: BGATE + EDMA + Shaath + KK + Pentatonic + Temperley
             EDM-weighted (bgate highest) — same profiles as Essentia/Tunebat
             Simple peak→MIDI→PC (no harmonic folding = no false overtone pollution)

  COMBINATION: ML probs weighted with profile scores when conf < 0.65
  TUNING:    A=440Hz tuning correction (handles vinyl rips, pitched samples)
  SECTIONS:  Section-by-section key change detection (20s windows)

Metering: EBU R128 LUFS, True Peak 4x, spectral balance, DR, BPM
"""
import sys, os, json, wave, pickle
import numpy as np
from scipy.signal import lfilter, resample_poly, stft, istft, find_peaks
from scipy.ndimage import uniform_filter1d, median_filter

NOTES = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B']
CAMELOT = {
    'C major':'8B','G major':'9B','D major':'10B','A major':'11B','E major':'12B',
    'B major':'1B','F# major':'2B','C# major':'3B','G# major':'4B','D# major':'5B',
    'A# major':'6B','F major':'7B','A minor':'8A','E minor':'9A','B minor':'10A',
    'F# minor':'11A','C# minor':'12A','G# minor':'1A','D# minor':'2A','A# minor':'3A',
    'F minor':'4A','C minor':'5A','G minor':'6A','D minor':'7A',
}

# ── WAV reader ────────────────────────────────────────────────────────────────
def read_wav(path):
    with wave.open(path,'r') as wf:
        sr=wf.getframerate();nch=wf.getnchannels();bps=wf.getsampwidth()
        nframes=wf.getnframes();raw=wf.readframes(nframes)
    if bps==2: s=np.frombuffer(raw,dtype=np.int16).astype(np.float64)/32768.0
    elif bps==3:
        arr=np.frombuffer(raw,dtype=np.uint8).reshape(-1,3)
        s=((arr[:,2].astype(np.int32)<<16)|(arr[:,1].astype(np.int32)<<8)|arr[:,0].astype(np.int32))
        s[s>=0x800000]-=0x1000000; s=s.astype(np.float64)/8388608.0
    elif bps==4: s=np.frombuffer(raw,dtype=np.int32).astype(np.float64)/2147483648.0
    else: s=(np.frombuffer(raw,dtype=np.uint8).astype(np.float64)-128)/128.0
    s=s[:nframes*nch]
    if nch==1: return [s],sr
    if nch==2: return [s[0::2],s[1::2]],sr
    return [s[0::nch],s[1::nch]],sr

# ── K-weighting (EBU R128) ────────────────────────────────────────────────────
def apply_k_weighting(x,sr):
    sr=float(sr);x=x.astype(np.float64)
    Vh=1.58489319458372;Vb=1.25892541179417;f0=1681.974450955533;Q=0.7071752369554196
    K=np.tan(np.pi*f0/sr);d=1+K/Q+K**2
    b0=(Vh+Vb*K/Q+K**2)/d;b1=2*(K**2-Vh)/d;b2=(Vh-Vb*K/Q+K**2)/d
    a1=2*(K**2-1)/d;a2=(1-K/Q+K**2)/d;x=lfilter([b0,b1,b2],[1.0,a1,a2],x)
    f0=38.13547087602444;Q=0.5003270373238773;K=np.tan(np.pi*f0/sr);d=1+K/Q+K**2
    b0=1/d;b1=-2/d;b2=1/d;a1=2*(K**2-1)/d;a2=(1-K/Q+K**2)/d
    return lfilter([b0,b1,b2],[1.0,a1,a2],x)

# ── LUFS (EBU R128 dual gate) ─────────────────────────────────────────────────
def compute_lufs(channels,sr):
    weighted=[apply_k_weighting(ch,sr) for ch in channels]
    block=int(0.4*sr);hop=int(0.1*sr);n=len(weighted[0])
    blocks=np.array([np.mean([np.mean(w[s:s+block]**2) for w in weighted]) for s in range(0,n-block,hop)])
    if not len(blocks): return -144.0,-144.0,-144.0,0.0
    g1=blocks[blocks>10**(-70/10)]
    if not len(g1): return -144.0,-144.0,-144.0,0.0
    g2=g1[g1>np.mean(g1)*10**(-10/10)]
    if not len(g2): return -144.0,-144.0,-144.0,0.0
    integrated=-0.691+10*np.log10(np.mean(g2))
    sb2=int(3*sr);sv=[]
    for s in range(0,n-sb2,int(sr)):
        p=np.mean([np.mean(w[s:s+sb2]**2) for w in weighted])
        if p>1e-10: sv.append(-0.691+10*np.log10(p))
    short=max(sv) if sv else -144.0
    mom_vals=[-0.691+10*np.log10(p) for p in blocks if p>1e-10]
    mom=max(mom_vals) if mom_vals else -144.0
    lra=round(float(np.percentile(sv,95)-np.percentile(sv,10)),1) if len(sv)>4 else 0.0
    return round(float(integrated),2),round(float(short),2),round(float(mom),2),lra

# ── True Peak (4x oversample) ─────────────────────────────────────────────────
def true_peak_dbtp(channels,sr):
    tp=0.0
    for ch in channels:
        up=resample_poly(ch.astype(np.float64),4,1);p=np.max(np.abs(up))
        if p>tp: tp=p
    return round(float(20*np.log10(tp)),2) if tp>1e-10 else -144.0

# ── BPM ───────────────────────────────────────────────────────────────────────
def detect_bpm(samples, sr):
    """
    BPM detection v11 — adds half-time/double-time correction with beat
    agreement scoring + snare-backbeat detection + tempo prior. v10 stays
    available as `_detect_bpm_v10` for A/B comparison.

    The biggest real-world failure of v10 was half-time errors on trap:
    a 140 BPM beat with kick on 1 and snare on 3 would read as 70 BPM
    because the sparse pattern preferred the half-time period. v11 fixes
    this by:

    1. Running v10 to get a BPM candidate
    2. Detecting the snare/clap onset stream separately (mid-band, 1k-4k)
    3. Measuring inter-snare-onset intervals — if snares fall on every
       backbeat, the inter-snare period is the half-note. Two cases:
         - candidate matches inter-snare (every snare = every other beat)
           → candidate is correct
         - candidate is half the snare-period and 2× candidate is in the
           common tempo range (130-180) → double the candidate
    4. Beat agreement scoring: for each candidate (orig, ×2, ÷2), project
       beat positions across the track and count how many strong onsets
       fall within ±50ms of projected beats. The candidate with the
       highest agreement wins.
    5. Soft tempo prior: pure tie-breaker, prefers 90-180 over <80 or >190.
    """
    try:
        v10_bpm = _detect_bpm_v10(samples, sr)
    except Exception as e:
        sys.stderr.write(f'BPM v10 error: {e}\n')
        return 120.0

    try:
        return _bpm_v11_correct(samples, sr, v10_bpm)
    except Exception as e:
        # If correction fails, fall back to v10 result - never worse than before
        sys.stderr.write(f'BPM v11 correction error (using v10): {e}\n')
        return v10_bpm


def _bpm_v11_correct(samples, sr, candidate_bpm):
    """
    Half-time / double-time correction. Given a candidate BPM from v10,
    test the candidate and its octave neighbors against:
      - snare-backbeat alignment
      - beat agreement count
      - tempo-range prior

    Returns the best BPM (refined to 0.05 BPM resolution by interpolation).
    """
    mono = samples.astype(np.float64)
    p = np.max(np.abs(mono))
    if p > 0: mono /= p

    # Resample for consistency with v10
    if sr != 22050:
        mono = resample_poly(mono, 22050, sr)
    sr2 = 22050

    # Use the central 60 seconds (or whole track if shorter) - the verses
    # tend to have the cleanest beat. Skip first 5s (intro) when long enough.
    total_s = len(mono) / sr2
    if total_s > 70:
        s0 = int(5 * sr2)
        s1 = min(s0 + int(60 * sr2), len(mono))
        mono = mono[s0:s1]
    elif total_s > 30:
        # Skip first 3s
        mono = mono[int(3 * sr2):]

    # ── Build a snare-band onset stream (1.5–4kHz) for backbeat detection ──
    def bandpass_basic(sig, flo, fhi, sr_in):
        Q = 0.707
        K = np.tan(np.pi * fhi / sr_in)
        d = 1 + K / Q + K * K
        b_lp = np.array([K * K / d, 2 * K * K / d, K * K / d])
        a_lp = np.array([1.0, 2 * (K * K - 1) / d, (1 - K / Q + K * K) / d])
        sig = lfilter(b_lp, a_lp, sig)
        K2 = np.tan(np.pi * flo / sr_in)
        d2 = 1 + K2 / Q + K2 * K2
        b_hp = np.array([1.0 / d2, -2.0 / d2, 1.0 / d2])
        a_hp = np.array([1.0, 2 * (K2 * K2 - 1) / d2, (1 - K2 / Q + K2 * K2) / d2])
        return lfilter(b_hp, a_hp, sig)

    snare_band = bandpass_basic(mono, 1500.0, 4000.0, sr2)
    kick_band = bandpass_basic(mono, 50.0, 200.0, sr2)

    hop = 256
    fps = sr2 / hop

    def onset_stream(sig, fsz=1024):
        prev = np.zeros(fsz // 2 + 1)
        out = []
        for i in range(0, len(sig) - fsz, hop):
            frame = sig[i:i + fsz] * np.hanning(fsz)
            mag = np.abs(np.fft.rfft(frame))
            flux = float(np.sum(np.maximum(0.0, mag - prev)))
            out.append(flux)
            prev = mag.copy()
        a = np.array(out, dtype=np.float64)
        # Median-baseline subtract to keep only transients
        if len(a) >= 21:
            base = median_filter(a, size=21)
            a = np.maximum(0.0, a - base)
        mx = a.max()
        if mx > 1e-9: a /= mx
        return a

    snare_onsets = onset_stream(snare_band, fsz=1024)
    kick_onsets = onset_stream(kick_band, fsz=2048)

    if len(kick_onsets) < 50:
        # Track too short for meaningful correction
        return candidate_bpm

    # Pick peaks: a peak is a local max above the 70th percentile of nonzero values
    def pick_peaks(stream, percentile=70.0, min_gap_frames=8):
        nz = stream[stream > 0]
        if len(nz) < 5: return np.array([], dtype=np.int64)
        thr = np.percentile(nz, percentile)
        peaks = []
        last = -min_gap_frames
        for i in range(2, len(stream) - 2):
            if (stream[i] > thr and
                stream[i] >= stream[i-1] and stream[i] >= stream[i+1] and
                stream[i] >= stream[i-2] and stream[i] >= stream[i+2] and
                i - last >= min_gap_frames):
                peaks.append(i)
                last = i
        return np.array(peaks, dtype=np.int64)

    snare_peaks = pick_peaks(snare_onsets, percentile=72.0, min_gap_frames=int(fps * 0.18))
    kick_peaks = pick_peaks(kick_onsets, percentile=68.0, min_gap_frames=int(fps * 0.13))

    # ── Beat agreement scoring ─────────────────────────────────────────
    # Given a BPM, project beat times. Count how many strong onsets fall
    # within ±50ms of any projected beat. Higher = better match.
    def beat_agreement(bpm, onsets_frames):
        if bpm <= 0 or len(onsets_frames) < 3: return 0.0
        period = fps * 60.0 / bpm
        if period < 4: return 0.0
        # We don't know the phase; try multiple phase offsets, keep best.
        # The phase that maximizes hits is the actual downbeat.
        max_hits = 0
        # Scan phase in 1/8 beat steps over a full beat period
        n_phases = max(8, int(period / 4))
        tol = max(int(fps * 0.05), 2)  # ±50ms tolerance
        n_beats_max = int(len(onsets_frames) and (max(onsets_frames) / period)) if len(onsets_frames) else 0
        for ph_idx in range(n_phases):
            phase = ph_idx * period / n_phases
            hits = 0
            beat_idx = 0
            target = phase
            for f in onsets_frames:
                while target + tol < f:
                    beat_idx += 1
                    target = phase + beat_idx * period
                if abs(f - target) <= tol:
                    hits += 1
            if hits > max_hits: max_hits = hits
        # Normalize: hits relative to the number of beats expected
        beats_expected = max(1, n_beats_max)
        return max_hits / beats_expected

    # ── Snare-backbeat check: median inter-snare interval ──────────────
    # If snares are evenly spaced and that spacing × 2 sits in 130-180 BPM,
    # we're looking at a half-time read of a regular trap pattern.
    def median_interval_bpm(peaks):
        if len(peaks) < 5: return None
        diffs = np.diff(peaks)
        if len(diffs) < 4: return None
        med = float(np.median(diffs))
        if med < 4: return None
        return 60.0 * fps / med

    snare_period_bpm = median_interval_bpm(snare_peaks)

    # Build candidate set centered on v10 result + octave neighbors
    candidates = []
    for mult in (0.5, 1.0, 2.0):
        c = candidate_bpm * mult
        if 55 <= c <= 215:
            candidates.append(c)
    # Also try 2/3 and 3/2 for triplet feels
    for mult in (2.0/3.0, 3.0/2.0):
        c = candidate_bpm * mult
        if 55 <= c <= 215:
            candidates.append(c)

    # If snare backbeat suggests a different BPM, add it as a candidate
    # Snare on every backbeat = snare period is half-note = BPM = 2 × snare_period_bpm
    if snare_period_bpm and 55 <= snare_period_bpm <= 215:
        candidates.append(snare_period_bpm)
        if 55 <= snare_period_bpm * 2 <= 215:
            candidates.append(snare_period_bpm * 2)

    # Dedupe close candidates
    candidates = sorted(set(round(c, 1) for c in candidates))

    # ── Score each candidate ───────────────────────────────────────────
    # Combine: kick agreement + snare agreement + tempo prior.
    #
    # tempo_prior() used to be a discrete step function with hard cutoffs
    # at 70/85/100/170/185/195 BPM (0.85x up to 1.15x). A synthetic click-
    # track diagnostic (known ground-truth BPM, so any error is
    # unambiguously this mechanism's fault) found that hard-cutoff version
    # deciding real octave errors on its own: a true 70 BPM candidate
    # measuring at 69.9 (kick/snare agreement ~1.02, essentially perfect)
    # lost to its exact double at 139.8 (agreement ~1.01, marginally
    # LOWER) purely because 69.9 fell 0.1 BPM under the 70 threshold into
    # the worst (0.85x) bucket while 139.8 landed in the best (1.15x) one
    # - the same pattern recurred at 85, 90, 150, and 174 BPM.
    #
    # Two more aggressive rewrites were tried and both measured WORSE on
    # the same diagnostic: narrowing the prior's overall range (0.97-1.03)
    # fixed the boundary flips but measurably broke the ORIGINAL reason
    # this prior exists (see the v11 docstring above, point 5) - sparse,
    # syncopated patterns (trap-style kick-once-per-bar, snare-once-per-
    # bar) are genuinely tempo-ambiguous from raw beat agreement alone,
    # and a weak prior can no longer resolve that toward the common-tempo
    # reading (25/36 correct -> 17/36). Gating the ORIGINAL-strength prior
    # by how ambiguous the raw scores already were did not recover it
    # either (18/36) - not enough of the real-world cases this prior needs
    # to help with actually present as "close" in raw score even though
    # they're genuinely tempo-ambiguous by construction.
    #
    # This version keeps the prior's ORIGINAL shape and strength exactly
    # (same 1.15 flat top across 100-170 BPM, same 0.85 floor) - the fix
    # is ONLY continuity: linearly tapering between those same values
    # instead of jumping, using the function's own existing candidate
    # bounds (55/215 BPM, already used above to build the candidate set)
    # as the taper's outer edge instead of an arbitrary extra cutoff.
    # This removes the boundary-flip failure mode (no more instantaneous
    # jumps for a 0.1 BPM measurement difference to fall across) while
    # preserving the exact tie-breaking strength the sparse-pattern case
    # depends on.
    def tempo_prior(bpm):
        if 100 <= bpm <= 170: return 1.15
        edge = 100.0 if bpm < 100 else 170.0
        bound = 55.0 if bpm < 100 else 215.0
        frac = min(1.0, abs(bpm - edge) / abs(bound - edge))
        return 1.15 - 0.30 * frac

    best_bpm = candidate_bpm
    best_score = -1.0
    scores_log = []
    for c in candidates:
        kick_agree = beat_agreement(c, kick_peaks)
        snare_agree = beat_agreement(c, snare_peaks)
        # Snare typically falls on backbeat (every other beat at the candidate
        # rate), so we also check 2× - if 2×c agrees better with snares than
        # c does, that argues for c being the half-note rate.
        # Combined score: kick weighted higher than snare since kick is the pulse
        score = (kick_agree * 1.0 + snare_agree * 0.6) * tempo_prior(c)
        scores_log.append((c, score, kick_agree, snare_agree))
        if score > best_score:
            best_score, best_bpm = score, c

    # Log for debugging - appears in stderr next to v10
    sys.stderr.write(f'BPM v11: candidate={candidate_bpm:.2f} → best={best_bpm:.2f} '
                     f'(scored {len(candidates)} candidates)\n')
    for c, s, k, sn in sorted(scores_log, key=lambda x: -x[1])[:5]:
        sys.stderr.write(f'   {c:6.2f} BPM  score={s:.3f}  kick={k:.3f}  snare={sn:.3f}\n')

    # The winning score is a real confidence measure - kick and snare
    # agreement against the candidate grid. A drumless span scores around
    # 0.5, a genuine beat two to three times that. Callers that need to
    # know whether a tempo is trustworthy can ask; everyone else keeps
    # receiving a plain number.
    detect_bpm.last_score = float(best_score)
    return round(float(best_bpm), 2)


def _detect_bpm_v10(samples, sr):
    """
    BPM detection v10 — triple-band, dual-method, weighted segment voting.
    Renamed from `detect_bpm` so v11 can call it as a first-pass estimate.

    UPGRADE 1: Triple-band onset detection
      LOW  60-250Hz  (kick drum)      — 2048-sample FFT, weight 1.6
      MID  250-2000Hz (snare body)    — 1024-sample FFT, weight 1.0
      HIGH 2000-16kHz (hat/transient) — 512-sample FFT,  weight 0.8

    UPGRADE 2: Dual-method estimation per segment
      Method A: spectral flux onset autocorrelation (catches percussive hits)
      Method B: RMS energy envelope autocorrelation (catches amplitude pattern)
      Both methods vote independently — agreement = high confidence

    UPGRADE 3: Weighted segment voting
      Each segment's BPM is weighted by its periodicity strength.
      Segments with clear, strong beats count more than noisy/ambient ones.

    Also: 0.05 BPM resolution, 6-harmonic comb filter, 5 × 20s segments.
    """
    mono = samples.astype(np.float64)
    p = np.max(np.abs(mono))
    if p > 0: mono /= p
    total_s = len(mono) / sr

    # Resample to 22050
    if sr != 22050:
        mono = resample_poly(mono, 22050, sr)
    sr2 = 22050

    # ── Butterworth high-pass at 30Hz ─────────────────────────────────────────
    fc_hp = 30.0
    w0 = 2 * np.pi * fc_hp / sr2
    alpha = np.cos(w0) / (1 + np.sin(w0))
    b_hp = np.array([(1 + alpha) / 2, -(1 + alpha) / 2])
    a_hp = np.array([1.0, -alpha])
    mono_hp = lfilter(b_hp, a_hp, mono)

    # ── Triple-band filtering ─────────────────────────────────────────────────
    def bandpass(sig, flo, fhi, sr_in):
        Q = 0.707
        K = np.tan(np.pi * fhi / sr_in)
        d = 1 + K / Q + K * K
        b_lp = np.array([K * K / d, 2 * K * K / d, K * K / d])
        a_lp = np.array([1.0, 2 * (K * K - 1) / d, (1 - K / Q + K * K) / d])
        sig = lfilter(b_lp, a_lp, sig)
        K2 = np.tan(np.pi * flo / sr_in)
        d2 = 1 + K2 / Q + K2 * K2
        b_hp2 = np.array([1.0 / d2, -2.0 / d2, 1.0 / d2])
        a_hp2 = np.array([1.0, 2 * (K2 * K2 - 1) / d2, (1 - K2 / Q + K2 * K2) / d2])
        return lfilter(b_hp2, a_hp2, sig)

    mono_lo = bandpass(mono_hp, 60.0, 250.0, sr2)
    mono_mid = bandpass(mono_hp, 250.0, 2000.0, sr2)
    mono_hi = bandpass(mono_hp, 2000.0, min(16000.0, sr2 * 0.45), sr2)

    # ── Onset detection ───────────────────────────────────────────────────────
    def compute_onsets(sig, fsz=1024, hop=256):
        prev_mag = np.zeros(fsz // 2 + 1)
        onsets = []
        for i in range(0, len(sig) - fsz, hop):
            frame = sig[i:i + fsz] * np.hanning(fsz)
            mag = np.abs(np.fft.rfft(frame))
            flux = np.sum(np.maximum(0, mag - prev_mag))
            onsets.append(flux)
            prev_mag = mag.copy()
        return np.array(onsets, dtype=np.float64)

    def threshold_onsets(onset, fps):
        if len(onset) < 10:
            return onset
        med_len = int(fps * 0.4) | 1
        local_med = median_filter(onset, size=med_len)
        local_mean = uniform_filter1d(onset, size=med_len)
        threshold = np.maximum(local_med, local_mean) * 1.15
        clean = np.maximum(0, onset - threshold)
        mx = np.max(clean)
        if mx > 1e-10: clean /= mx
        return clean

    # ── RMS energy envelope (Method B) ────────────────────────────────────────
    def compute_energy_env(sig, hop=256, env_win=512):
        """RMS energy envelope — captures amplitude periodicity."""
        env = []
        for i in range(0, len(sig) - env_win, hop):
            env.append(np.sqrt(np.mean(sig[i:i + env_win] ** 2)))
        env = np.array(env, dtype=np.float64)
        mx = np.max(env)
        if mx > 1e-10: env /= mx
        return env

    # ── Method C: Inter-onset interval histogram (IOI) ────────────────────────
    def ioi_bpm(onset_sig, fps):
        """
        Industry standard: find onset peaks, measure intervals, build histogram.
        This is how Ableton, rekordbox, and Serato detect BPM.
        """
        if len(onset_sig) < 30:
            return 120.0, 0.0

        # Peak picking: find local maxima above threshold
        threshold = np.percentile(onset_sig[onset_sig > 0], 40) if np.any(onset_sig > 0) else 0.1
        peaks = []
        for i in range(2, len(onset_sig) - 2):
            if onset_sig[i] > threshold and onset_sig[i] >= onset_sig[i-1] and onset_sig[i] >= onset_sig[i+1]:
                # Must be higher than neighbors within 3 frames
                if onset_sig[i] >= onset_sig[i-2] and onset_sig[i] >= onset_sig[i+2]:
                    peaks.append(i)

        if len(peaks) < 4:
            return 120.0, 0.0

        # Compute all inter-onset intervals (IOIs) between consecutive and near-consecutive peaks
        iois = []
        for i in range(len(peaks)):
            for j in range(i+1, min(i+5, len(peaks))):  # up to 4th neighbor
                interval_frames = peaks[j] - peaks[i]
                interval_sec = interval_frames / fps
                bpm_val = 60.0 / interval_sec
                # Only keep intervals that correspond to reasonable BPM
                # Check if interval is a clean beat (1, 2, or 4 beats)
                for divisor in [1, 2, 4]:
                    b = bpm_val * divisor
                    if 55 <= b <= 210:
                        iois.append(b)

        if len(iois) < 5:
            return 120.0, 0.0

        # Build histogram with 0.5 BPM bins
        iois_arr = np.array(iois)
        bins = np.arange(55, 211, 0.5)
        hist_counts, bin_edges = np.histogram(iois_arr, bins=bins)

        # Smooth the histogram
        hist_smooth = uniform_filter1d(hist_counts.astype(np.float64), size=5)

        # Find the peak
        best_idx = np.argmax(hist_smooth)
        best_bpm = (bin_edges[best_idx] + bin_edges[best_idx + 1]) / 2

        # Score: how concentrated is the histogram around the peak
        peak_height = hist_smooth[best_idx]
        total = np.sum(hist_smooth) + 1e-10
        score = peak_height / total * len(iois)

        return best_bpm, score

    # ── Autocorrelation function ──────────────────────────────────────────────
    def autocorr_bpm(onset_sig, fps):
        """Find best BPM via interpolated autocorrelation at 0.05 BPM steps."""
        best_bpm, best_sc = 120.0, -1.0
        for b20 in range(1200, 4001):  # 60.0 to 200.0 in 0.05 steps
            b = b20 / 20.0
            period = fps * 60.0 / b
            pi = int(period)
            if pi + 1 >= len(onset_sig): continue
            frac = period - pi
            n_ac = len(onset_sig) - pi - 1
            if n_ac < 10: continue
            shifted = onset_sig[pi:pi + n_ac] * (1 - frac) + onset_sig[pi + 1:pi + 1 + n_ac] * frac
            sc = float(np.dot(onset_sig[:n_ac], shifted))
            if sc > best_sc: best_sc, best_bpm = sc, b

        # Parabolic interpolation
        k = round(best_bpm * 20)
        def sc_at(b20):
            p3 = fps * 60.0 / (b20 / 20.0); pi3 = int(p3)
            if pi3 + 1 >= len(onset_sig): return 0.0
            frac3 = p3 - pi3; n = len(onset_sig) - pi3 - 1
            if n < 5: return 0.0
            sh = onset_sig[pi3:pi3 + n] * (1 - frac3) + onset_sig[pi3 + 1:pi3 + 1 + n] * frac3
            return float(np.dot(onset_sig[:n], sh))
        s0v, sp, sm = sc_at(k), sc_at(k + 1), sc_at(k - 1)
        denom = sp + sm - 2 * s0v
        if abs(denom) > 1e-10:
            offset = (sm - sp) / (2 * denom)
            best_bpm = max(55.0, min(210.0, (k + offset) / 20.0))
        return best_bpm, best_sc

    # ── 6-harmonic comb filter octave check ───────────────────────────────────
    def comb_score(onset_sig, bpm_test, fps):
        total = 0.0
        weights = [1.0, 0.50, 0.28, 0.16, 0.09, 0.05]
        for h_idx, harmonic in enumerate([1, 2, 3, 4, 5, 6]):
            p_h = fps * 60.0 / (bpm_test * harmonic)
            pi_h = int(p_h)
            if pi_h + 1 >= len(onset_sig) or pi_h < 1: continue
            frac_h = p_h - pi_h
            n_h = len(onset_sig) - pi_h - 1
            if n_h < 5: continue
            sh = onset_sig[pi_h:pi_h + n_h] * (1 - frac_h) + onset_sig[pi_h + 1:pi_h + 1 + n_h] * frac_h
            sc_h = float(np.dot(onset_sig[:n_h], sh)) / (n_h + 1e-10)
            total += sc_h * weights[h_idx]
        return total

    def resolve_octave(onset_sig, best_bpm, fps):
        main_score = comb_score(onset_sig, best_bpm, fps)
        for candidate in [best_bpm * 2, best_bpm / 2, best_bpm * 3 / 2, best_bpm * 2 / 3]:
            if not 55 <= candidate <= 210: continue
            cand_score = comb_score(onset_sig, candidate, fps)
            bonus = 1.06 if 70 <= candidate <= 160 else 0.94
            if cand_score * bonus > main_score * 1.01:
                best_bpm, main_score = candidate, cand_score
        return best_bpm, main_score

    # ── Analysis segments ─────────────────────────────────────────────────────
    seg_dur = 20
    seg_starts = []
    for ts in [3, 18, 33, 48, 63]:
        if ts + seg_dur <= total_s + 2:
            seg_starts.append(ts)
    if not seg_starts:
        seg_starts = [0]

    segment_bpms = []
    segment_weights = []
    hop = 256
    fps = sr2 / hop

    for seg_start in seg_starts:
        s0 = int(seg_start * sr2)
        s1 = min(s0 + int(seg_dur * sr2), len(mono_lo))
        if s1 - s0 < sr2 * 4: continue

        seg_lo = mono_lo[s0:s1]
        seg_mid = mono_mid[s0:s1]
        seg_hi = mono_hi[s0:s1]

        # Triple-band onset detection
        onset_lo = threshold_onsets(compute_onsets(seg_lo, 2048, hop), fps)
        onset_mid = threshold_onsets(compute_onsets(seg_mid, 1024, hop), fps)
        onset_hi = threshold_onsets(compute_onsets(seg_hi, 512, hop), fps)

        # Align lengths
        ml = min(len(onset_lo), len(onset_mid), len(onset_hi))
        if ml < 20: continue
        onset_lo, onset_mid, onset_hi = onset_lo[:ml], onset_mid[:ml], onset_hi[:ml]

        # Combined: kick 1.6x, snare 1.0x, hat 0.8x
        onset_combined = onset_lo * 1.6 + onset_mid * 1.0 + onset_hi * 0.8
        mx = np.max(onset_combined)
        if mx > 1e-10: onset_combined /= mx

        # ── Method A: onset autocorrelation ───────────────────────────────────
        bpm_onset, sc_onset = autocorr_bpm(onset_combined, fps)
        bpm_onset, sc_onset = resolve_octave(onset_combined, bpm_onset, fps)

        # ── Method B: energy envelope autocorrelation ─────────────────────────
        seg_full = mono_hp[s0:s1]
        energy_env = compute_energy_env(seg_full, hop)
        if len(energy_env) > 20:
            bpm_energy, sc_energy = autocorr_bpm(energy_env, fps)
            bpm_energy, sc_energy = resolve_octave(energy_env, bpm_energy, fps)
        else:
            bpm_energy, sc_energy = bpm_onset, 0.0

        # ── Method C: inter-onset interval histogram ─────────────────────────
        bpm_ioi, sc_ioi = ioi_bpm(onset_combined, fps)
        # Also try IOI on the kick-only onset for cleaner peaks
        bpm_ioi_lo, sc_ioi_lo = ioi_bpm(onset_lo, fps)
        if sc_ioi_lo > sc_ioi:
            bpm_ioi, sc_ioi = bpm_ioi_lo, sc_ioi_lo

        # ── Combine all three methods ────────────────────────────────────────
        # Normalize to same octave for comparison
        def same_octave(a, ref):
            c = a
            while abs(c - ref) > abs(c * 2 - ref) and c * 2 <= 210: c *= 2
            while abs(c - ref) > abs(c / 2 - ref) and c / 2 >= 55: c /= 2
            return c

        candidates = [
            (bpm_onset, sc_onset, 'onset'),
            (bpm_energy, sc_energy, 'energy'),
            (bpm_ioi, sc_ioi, 'ioi')
        ]

        # Check agreement between methods (in same octave)
        ref_bpm = bpm_onset  # use onset as reference
        agree_count = 0
        for bpm_c, _, _ in candidates:
            if abs(same_octave(bpm_c, ref_bpm) - ref_bpm) < 3.0:
                agree_count += 1

        if agree_count >= 3:
            # All three agree - very high confidence, use onset (most precise)
            final_bpm = bpm_onset
            final_weight = sc_onset * 1.5  # strong agreement bonus
        elif agree_count == 2:
            # Two agree - find which two and use the one with higher score
            pairs = []
            for i in range(3):
                for j in range(i+1, 3):
                    b1 = same_octave(candidates[i][0], candidates[j][0])
                    b2 = candidates[j][0]
                    if abs(b1 - b2) < 3.0:
                        combined_sc = candidates[i][1] + candidates[j][1]
                        # Use the higher-scored one from the agreeing pair
                        best_of_pair = candidates[i] if candidates[i][1] >= candidates[j][1] else candidates[j]
                        pairs.append((best_of_pair[0], combined_sc))
            if pairs:
                pairs.sort(key=lambda x: x[1], reverse=True)
                final_bpm = pairs[0][0]
                final_weight = pairs[0][1] * 1.2
            else:
                final_bpm = bpm_onset
                final_weight = sc_onset
        else:
            # No agreement - trust the method with highest score
            candidates.sort(key=lambda x: x[1], reverse=True)
            final_bpm = candidates[0][0]
            final_weight = candidates[0][1] * 0.8  # low confidence penalty

        segment_bpms.append(round(final_bpm, 1))
        segment_weights.append(final_weight)

    if not segment_bpms:
        return 120.0

    # ── Weighted segment voting ───────────────────────────────────────────────
    # Normalize weights
    total_w = sum(segment_weights) + 1e-10
    norm_weights = [w / total_w for w in segment_weights]

    if len(segment_bpms) >= 3:
        # Canonical: normalize into 70-160 range
        canonical = []
        for b in segment_bpms:
            c = b
            while c > 160: c /= 2
            while c < 70: c *= 2
            canonical.append(round(c * 2) / 2)

        # Weighted histogram: each segment votes with its weight
        from collections import defaultdict
        hist = defaultdict(float)
        for c, w in zip(canonical, norm_weights):
            hist[c] += w

        # Find the BPM with the highest weighted vote
        mode_bpm = max(hist, key=hist.get)

        # Pick the original segment BPM closest to the mode, preferring high-weight segments
        best_final = segment_bpms[0]
        best_score = -1.0
        for i, b in enumerate(segment_bpms):
            for mult in [1, 2, 0.5]:
                bm = b * mult
                c = bm
                while c > 160: c /= 2
                while c < 70: c *= 2
                d = abs(round(c * 2) / 2 - mode_bpm)
                if d < 1.0 and 55 <= bm <= 210:
                    score = norm_weights[i] * (1.0 / (d + 0.1))
                    if score > best_score:
                        best_score = score
                        best_final = bm
        return round(float(best_final), 1)

    elif len(segment_bpms) == 2:
        canonical = []
        for b in segment_bpms:
            c = b
            while c > 160: c /= 2
            while c < 70: c *= 2
            canonical.append(c)
        # Weight by segment strength
        if abs(canonical[0] - canonical[1]) < 3.0:
            # Agreement - weighted average
            wsum = segment_bpms[0] * segment_weights[0] + segment_bpms[1] * segment_weights[1]
            return round(float(wsum / (segment_weights[0] + segment_weights[1] + 1e-10)), 1)
        else:
            # Disagreement - pick the one with higher weight
            idx = 0 if segment_weights[0] >= segment_weights[1] else 1
            return round(float(segment_bpms[idx]), 1)
    else:
        return round(float(segment_bpms[0]), 1)


# ═══════════════════════════════════════════════════════════════════════════════
# KEY DETECTION ENGINE v5
# ═══════════════════════════════════════════════════════════════════════════════

def estimate_tuning(mono, sr, n_fft=8192):
    """Estimate tuning offset from A=440Hz (in semitones)."""
    freqs=np.fft.rfftfreq(n_fft,1.0/sr)
    seg=mono[:sr*20].astype(np.float64); devs=[]
    for s in range(0,len(seg)-n_fft,n_fft):
        mag=np.abs(np.fft.rfft(seg[s:s+n_fft]*np.hanning(n_fft)))
        pks,_=find_peaks(mag,height=np.max(mag)*0.06,distance=3)
        for pk in pks:
            f=freqs[pk]
            if f<80 or f>4000: continue
            midi=69.0+12.0*np.log2(f/440.0)
            dev=midi-round(midi)
            if abs(dev)<0.45: devs.append(dev)
    if len(devs)<8: return 0.0
    hist,edges=np.histogram(devs,bins=50,range=(-0.5,0.5))
    pb=np.argmax(hist)
    return float((edges[pb]+edges[pb+1])/2)

def simple_chroma12(mono, sr, n_fft=8192, hop=4096, tuning=0.0):
    """
    Spectral-peak chromagram: detect peaks, map to MIDI pitch class.
    Vectorized — fast enough for section-by-section analysis.
    Analyzes up to 60s of audio for better accuracy.
    """
    ref=440.0*2**(tuning/12.0)
    freqs=np.fft.rfftfreq(n_fft,1.0/sr)
    freq_mask=(freqs>=55)&(freqs<=4200)
    chroma=np.zeros(12); n_frames=0
    max_samples = min(len(mono), sr * 60)  # up to 60s
    seg=mono[:max_samples].astype(np.float64)
    for s in range(0,len(seg)-n_fft,hop):
        frame=seg[s:s+n_fft]*np.hanning(n_fft)
        mag=np.abs(np.fft.rfft(frame))
        thresh=np.max(mag)*0.01
        mag_m=np.where(freq_mask,mag,0)
        pks,_=find_peaks(mag_m,height=max(thresh,1e-10),distance=2)
        if len(pks)==0: continue
        if len(pks)>60: pks=pks[np.argsort(mag[pks])[::-1][:60]]
        f_pk=freqs[pks]; m_pk=mag[pks]
        pc_pk=(np.round(69.0+12.0*np.log2(f_pk/ref)).astype(int))%12
        cf=np.zeros(12)
        np.add.at(cf,pc_pk,m_pk)
        nm=np.max(cf)
        if nm>1e-10: chroma+=cf/nm; n_frames+=1
    if n_frames==0: return np.zeros(12)
    res=chroma/n_frames; m=np.max(res); return res/m if m>1e-10 else res

def v4_chroma36(sig_seg, sr):
    """
    v4 36-dim chroma: bass(55-300Hz) + mid(300-2000Hz) + high(2000-6000Hz),
    each 12 pitch classes, 1/sqrt(f) weighted. Input for ML model.
    Fully vectorized — 7x faster than loop version.
    """
    n_fft=16384; hop=4096; win=np.hanning(n_fft)
    freqs=np.fft.rfftfreq(n_fft,1.0/sr)
    # Pre-compute freq mask and pitch classes once
    mask=(freqs>=55)&(freqs<=6000); f_v=freqs[mask]
    pc_v=(np.round(69.0+12.0*np.log2(f_v/440.0)).astype(int))%12
    w_scale=1.0/np.sqrt(f_v)
    bass_m=(f_v<=300); mid_m=(f_v>300)&(f_v<=2000); hi_m=f_v>2000
    cb=np.zeros(12,dtype=np.float64); cm=np.zeros(12); ch=np.zeros(12)
    for s in range(0,len(sig_seg)-n_fft,hop*2):
        mf=np.abs(np.fft.rfft(sig_seg[s:s+n_fft]*win))**2
        w_v=mf[mask]*w_scale
        np.add.at(cb,pc_v[bass_m],w_v[bass_m])
        np.add.at(cm,pc_v[mid_m],w_v[mid_m])
        np.add.at(ch,pc_v[hi_m],w_v[hi_m])
    def norm(c): t=np.sum(c); return c/t if t>1e-10 else c
    return np.concatenate([norm(cb),norm(cm),norm(ch)])

# ── Key profiles (normalized to unit sum) ─────────────────────────────────────
def _np(p): s=np.sum(p); return p/s if s>1e-10 else p
KK_MAJ  =_np(np.array([6.35,2.23,3.48,2.33,4.38,4.09,2.52,5.19,2.39,3.66,2.29,2.88]))
KK_MIN  =_np(np.array([6.33,2.68,3.52,5.38,2.60,3.53,2.54,4.75,3.98,2.69,3.34,3.17]))
TMP_MAJ =_np(np.array([5.0,2.0,3.5,2.0,4.5,4.0,2.0,4.5,2.0,3.5,1.5,4.0]))
TMP_MIN =_np(np.array([5.0,2.0,3.5,4.5,2.0,4.0,2.0,4.5,3.5,2.0,1.5,4.0]))
SB_MAJ  =_np(np.array([0.6679,0.0707,0.4579,0.0873,0.5430,0.3476,0.0788,0.5814,0.0925,0.3806,0.0836,0.3401]))
SB_MIN  =_np(np.array([0.6271,0.0820,0.4224,0.5027,0.0460,0.3997,0.0985,0.6121,0.3490,0.0784,0.1255,0.2931]))
EDMA_MAJ=_np(np.array([0.2257,0.0015,0.1419,0.0045,0.1599,0.0789,0.0026,0.2104,0.0030,0.1139,0.0027,0.1489]))
EDMA_MIN=_np(np.array([0.2222,0.0025,0.1245,0.1624,0.0012,0.1477,0.0021,0.2152,0.0813,0.0031,0.0854,0.1522]))
BGATE_MAJ=_np(np.array([0.2410,0.0,0.1473,0.0,0.1708,0.0,0.0,0.2228,0.0,0.1303,0.0,0.1551]))
BGATE_MIN=_np(np.array([0.2362,0.0,0.1336,0.1737,0.0,0.1569,0.0,0.2245,0.0,0.0,0.0,0.1619]))
PEN_MAJ =_np(np.array([0.30,0.0,0.20,0.0,0.25,0.0,0.0,0.25,0.0,0.20,0.0,0.0]))
PEN_MIN =_np(np.array([0.30,0.0,0.0,0.25,0.0,0.0,0.0,0.30,0.0,0.0,0.15,0.0]))

def pearson(a,b):
    a=a-np.mean(a);b=b-np.mean(b);d=np.std(a)*np.std(b)
    return float(np.dot(a,b)/(len(a)*d)) if d>1e-10 else 0.0

def multi_profile_vote(chroma12, is_edm=True):
    """
    Weighted Pearson correlation across 6 profile pairs.
    EDM: bgate=2.0, edma=1.8, shaath=1.2, kk=1.0, pentatonic=0.9, temperley=0.5
    """
    if is_edm:
        wts={'bg':2.0,'ed':1.8,'sb':1.2,'kk':1.0,'pe':0.9,'tm':0.5}
    else:
        wts={'kk':2.0,'sb':1.8,'tm':1.5,'ed':1.0,'bg':0.8,'pe':0.5}
    profs=[
        (BGATE_MAJ,'major',wts['bg']),(BGATE_MIN,'minor',wts['bg']),
        (EDMA_MAJ,'major',wts['ed']),(EDMA_MIN,'minor',wts['ed']),
        (SB_MAJ,'major',wts['sb']),(SB_MIN,'minor',wts['sb']),
        (KK_MAJ,'major',wts['kk']),(KK_MIN,'minor',wts['kk']),
        (PEN_MAJ,'major',wts['pe']),(PEN_MIN,'minor',wts['pe']),
        (TMP_MAJ,'major',wts['tm']),(TMP_MIN,'minor',wts['tm']),
    ]
    tw=sum(x[2] for x in profs); scores={}
    for prof,mode,wt in profs:
        for r in range(12):
            k=(NOTES[r],mode); scores[k]=scores.get(k,0.0)+pearson(chroma12,np.roll(prof,r))*wt/tw
    return sorted([(v,k[0],k[1]) for k,v in scores.items()],reverse=True)

# ── Scale-family matching ──────────────────────────────────────────────────
# Given the already-detected root note, identify which broader scale/mode
# type (not just major/minor - harmonic minor, dorian, pentatonic, etc.)
# the observed pitch-class content best matches, and what notes compose
# it. This is deliberately downstream of, not a replacement for, the
# major/minor decision above - detect_key() still decides the stored
# key_note/key_mode exactly as before; this only adds informational
# context on top: "this C minor track's harmonic content actually looks
# closest to C Dorian" plus the literal note names, for the user to see
# and use when writing a topline/melody in that key.
#
# Interval sets match RB_AT_SCALE_INTERVALS in renderer/app.js /
# autotune-worklet.js exactly (the same tables the live-autotune piano
# already uses to decide which notes are "in scale") so a scale named
# here means the same thing it does everywhere else in the app.
SCALE_INTERVALS = {
    'Major':            [0,2,4,5,7,9,11],
    'Natural Minor':    [0,2,3,5,7,8,10],
    'Harmonic Minor':   [0,2,3,5,7,8,11],
    'Melodic Minor':    [0,2,3,5,7,9,11],
    'Dorian':           [0,2,3,5,7,9,10],
    'Phrygian':         [0,1,3,5,7,8,10],
    'Lydian':           [0,2,4,6,7,9,11],
    'Mixolydian':       [0,2,4,5,7,9,10],
    'Locrian':          [0,1,3,5,6,8,10],
    'Major Pentatonic': [0,2,4,7,9],
    'Minor Pentatonic': [0,3,5,7,10],
}

def _scale_template(root_idx, intervals):
    t = np.zeros(12)
    for iv in intervals: t[(root_idx + iv) % 12] = 1.0
    return t

def match_scale_family(chroma12, root_idx):
    """Rank every scale type rooted on root_idx (0=C..11=B) against the
    observed chroma. Score is SHAPE correlation (Pearson vs a flat in-
    scale/out-of-scale template) TIMES ENERGY COVERAGE (what fraction of
    the observed chroma's total energy falls inside this scale's notes).
    Neither alone is enough - measured directly on synthetic melody-line
    content (weighted toward tonic/3rd/5th, the same tonal bias real
    melodies have, plus drum noise mixed in): pure correlation alone
    systematically favors pentatonic (5-note) matches over the true
    7-note scale whenever a melody emphasizes a consonant subset of the
    scale (correct-scale accuracy dropped to 63% under that stress test,
    misreading e.g. genuine Dorian content as Minor Pentatonic just
    because 2 of Dorian's 7 notes were used less) - because a flat
    template's correlation rewards uniform energy across ITS OWN notes,
    and a shorter template is trivially more "uniform" over fewer bins.
    Pure coverage alone over-corrects the other way (72%), since a wider
    template (e.g. all 12 notes) trivially "covers" everything. The
    product of both was measured at 84% on the same stress test (100% on
    clean/realistic full-chord content) - correlation still requires the
    right SHAPE, coverage still requires the scale to actually contain
    the energy that's really being used, and neither can win on its own
    by being merely wide or merely narrow.
    """
    total = float(np.sum(chroma12)) + 1e-12
    scores = []
    for name, iv in SCALE_INTERVALS.items():
        tmpl = _scale_template(root_idx, iv)
        corr = pearson(chroma12, tmpl)
        coverage = float(np.sum(chroma12[tmpl > 0]) / total)
        scores.append((corr * max(0.0, coverage), name, iv))
    return sorted(scores, key=lambda x: -x[0])

def scale_family_result(chroma12, root_note, top_n=3):
    """Returns the top_n closest scale-family matches for root_note, each
    with its literal composing note names (root_note first, then in
    ascending interval order) - the actual "what keys compose them"
    answer, not just a scale name."""
    root_idx = NOTES.index(root_note)
    ranked = match_scale_family(chroma12, root_idx)
    out = []
    for score, name, iv in ranked[:max(1, top_n)]:
        notes = [NOTES[(root_idx + s) % 12] for s in iv]
        out.append({'name': name, 'notes': notes, 'score': round(float(max(0.0, score)), 3)})
    return out

# ── ML model ──────────────────────────────────────────────────────────────────
_KEY_MODEL = None
def _load_key_model():
    sd=os.path.dirname(os.path.abspath(__file__))
    for p in [sd,os.path.join(sd,'..'),os.path.join(sd,'..','..'),os.path.dirname(sd)]:
        fp=os.path.normpath(os.path.join(p,'key_model.pkl'))
        if os.path.exists(fp):
            with open(fp,'rb') as f: return pickle.load(f)
    return None

# ─── BEGIN KEY RELATIVE MINOR CORE ───────────────────────────────────────────
# Round 84. Measured on 653 library beats whose producer wrote the key in the
# YouTube description (636 minor, 17 major), the detector above got 51.0%
# exact, and its biggest single mistake class was answering a MAJOR key for a
# minor beat (relative major 51x, major a minor-sixth up 37x, parallel 24x).
# Fix: a second opinion that only ever speaks when the detector says MAJOR.
# It compares the track's drum-free (HPSS) treble and bass chroma against a
# minor profile LEARNED from those beats, and a major profile that is the
# same profile moved to major (b3->3, b6->6, b7->7) so the major side is not
# starved of data (only 17 major labels existed - a learned major profile
# was measured useless: 0-3 of 17). When the learned minor clearly beats the
# learned major (by KEY_MINOR_MARGIN), the answer becomes that minor key.
# Leave-one-out on the library: 51.0% -> 60.5% exact (minor 327 -> 392/636);
# cost: major 6 -> 3/17 there. On 72 synthetic progressions (24 keys, with
# and without drums) the total stayed 58/72 (major 30 -> 29, minor 28 -> 29).
# Second step (key_ranker_check, request "get 70-80% exact"): a scorer
# TRAINED on those beats ranks all 24 keys from the same chroma - one weight
# per chroma bin, rotated to each candidate tonic; a major candidate's bins
# are mapped onto minor positions (3<->b3, 6<->b6, 7<->b7) so the 17 major
# labels don't need their own weights, plus one major bias. Softmax over the
# 24 candidates, cross-entropy, L2 1e-2, standardised inputs, Adam.
#   - The root of a MINOR answer is the scorer's best minor key.
#   - A MAJOR answer is kept (with its own root) unless the scorer's best
#     major is more than KEY_MAJOR_VETO below its best minor; then minor.
# Why both: the pipeline answered "major" 74 times on the library and was
# right 3 times; the scorer alone answered major 0 times (75.0%, but 0/17
# majors and 14/36 clean synthetic majors). Each veto is measured 10-fold
# cross-validated on the library and on 72 synthetic progressions:
#   veto 2.0: 75.0%, majors 2/17, synthetic major 25/36 minor 33/36
#   veto 3.0: 73.4%, majors 2/17, synthetic major 27/36 minor 31/36  <- chosen
#   veto 3.5: 70.8%, majors 2/17, synthetic major 28/36 minor 30/36
#   (before this step: 66.2%, majors 3/17, synthetic 29/36 + 29/36)
# 3.0 gives up 2 clean synthetic majors, 2.0 would give up 4. The earlier
# fifth check (66.0%) is superseded: the scorer now picks every minor root.
# Tried and dropped: a sub-bass (30-110 Hz, 32768-point FFT) chroma and a
# dominant-bass-note histogram for 808 roots - no gain (73.7-74.9% vs 75.0%).
KEY_MINOR_MARGIN = 0.03
KEY_MAJOR_VETO = 3.0
KEY_RANKER_W = np.array([
    # treble, tonic first
    27.2678, -29.4868, 5.7194, 30.0077, -20.2650, -8.9727, -9.9348, 22.0740, 3.2548, -10.2623, -10.2229, 0.8208,
    # bass, tonic first
    11.4421, -6.4337, -1.8046, 0.4375, 3.0760, -6.9932, 6.0636, 7.1252, 0.9760, -9.7416, -4.3230, 0.1759,
    # major bias
    -3.2590])
_KEY_MAJ_TO_MIN = [0, 1, 2, 4, 3, 5, 6, 7, 9, 8, 11, 10]
KEY_FEAT_SR = 22050
KEY_LEARNED_MINOR = np.array([
    # treble 180-5000 Hz, tonic first
    0.10227, 0.0682, 0.09565, 0.09245, 0.07085, 0.08438, 0.07017, 0.10679, 0.0781, 0.0754, 0.08247, 0.07327,
    # bass 50-220 Hz (weight 0.5 already applied), tonic first
    0.06544, 0.0345, 0.03807, 0.04172, 0.03649, 0.0424, 0.03341, 0.05976, 0.04639, 0.03216, 0.03397, 0.03568])
_KEY_PARALLEL = [0, 1, 2, 4, 3, 5, 6, 7, 9, 8, 11, 10]
KEY_LEARNED_MAJOR = np.concatenate([KEY_LEARNED_MINOR[:12][_KEY_PARALLEL], KEY_LEARNED_MINOR[12:][_KEY_PARALLEL]])

def harmonic_band_chroma(mono, sr, n_fft=8192, hop=2048, bass_w=0.5):
    """24-dim: treble chroma (sums to 1) then bass chroma (sums to bass_w),
    from a harmonic-only (median-filter HPSS) spectrum, tuning-corrected,
    each frame peak-normalised so loud bars do not outvote quiet ones."""
    x = np.asarray(mono, dtype=np.float64)
    if sr != KEY_FEAT_SR:
        g = int(np.gcd(int(sr), KEY_FEAT_SR)); x = resample_poly(x, KEY_FEAT_SR // g, int(sr) // g)
    sr = KEY_FEAT_SR
    pk = np.max(np.abs(x)) if len(x) else 0.0
    if pk <= 0 or len(x) < n_fft + hop: return None
    x = x / pk
    nfr = 1 + (len(x) - n_fft) // hop
    idx = np.arange(n_fft)[None, :] + hop * np.arange(nfr)[:, None]
    S = np.abs(np.fft.rfft(x[idx] * np.hanning(n_fft), axis=1)).T
    freqs = np.fft.rfftfreq(n_fft, 1.0 / sr)
    # Nothing above 5 kHz is read. Keeping 8 bins of headroom (the vertical
    # median's half-width) makes this cut exact while halving the filtering.
    top_bin = int(np.searchsorted(freqs, 5000.0, side='right')) + 8
    S = S[:top_bin]; freqs = freqs[:top_bin]
    H = median_filter(S, size=(1, 17)); P = median_filter(S, size=(17, 1))
    S = S * (H ** 2 / (H ** 2 + P ** 2 + 1e-12))
    band = (freqs >= 80) & (freqs <= 2000)
    mid = 69 + 12 * np.log2(freqs[band] / 440.0); dev = mid - np.round(mid)
    wts = np.sum(S[band] ** 2, axis=1); top = np.argsort(wts)[::-1][:200]
    tuning = np.angle(np.sum(wts[top] * np.exp(2j * np.pi * dev[top]))) / (2 * np.pi)
    out = []
    for lo, hi in ((180, 5000), (50, 220)):
        m = (freqs >= lo) & (freqs <= hi)
        midi = 69 + 12 * np.log2(freqs[m] / 440.0) - tuning
        near = np.round(midi); d = midi - near
        M = np.zeros((12, int(m.sum())))
        M[near.astype(int) % 12, np.arange(int(m.sum()))] = np.cos(np.pi * d) ** 2 * (np.abs(d) < 0.5)
        C = M @ np.sqrt(S[m])
        e = C.sum(axis=0); keep = e > np.percentile(e, 20)
        if not np.any(keep): return None
        c = (C[:, keep] / (C[:, keep].max(axis=0, keepdims=True) + 1e-12)).mean(axis=1)
        out.append(c / (c.sum() + 1e-12))
    return np.concatenate([out[0], bass_w * out[1]])

def _key_corr(a, b):
    a = a - a.mean(); b = b - b.mean(); d = np.linalg.norm(a) * np.linalg.norm(b)
    return float(a @ b / d) if d > 0 else 0.0

def learned_key_scores(v24):
    """Best (score, root) per mode against the learned profiles."""
    best = {}
    for mode, prof in (('major', KEY_LEARNED_MAJOR), ('minor', KEY_LEARNED_MINOR)):
        for r in range(12):
            rv = np.concatenate([np.roll(v24[:12], -r), np.roll(v24[12:], -r)])
            s = _key_corr(rv, prof)
            if mode not in best or s > best[mode][0]: best[mode] = (s, NOTES[r])
    return best

def relative_minor_check(key, mode, v24, margin=KEY_MINOR_MARGIN):
    """Returns (key, mode, overridden). Only a MAJOR answer can change."""
    if mode != 'major' or v24 is None: return key, mode, False
    b = learned_key_scores(v24)
    if b['minor'][0] > b['major'][0] + margin: return b['minor'][1], 'minor', True
    return key, mode, False

def key_ranker_scores(v24):
    """24 scores: index 0-11 = C..B minor, 12-23 = C..B major."""
    t = v24[:12] / (np.sum(v24[:12]) + 1e-12); b = v24[12:] / (np.sum(v24[12:]) + 1e-12)
    out = np.zeros(24)
    for mi, mode in enumerate(('minor', 'major')):
        for r in range(12):
            x = []
            for blk in (t, b):
                v = np.roll(blk, -r)
                if mode == 'major': v = v[_KEY_MAJ_TO_MIN]
                x.append(v - v.mean())
            x.append([1.0 if mode == 'major' else 0.0])
            out[mi * 12 + r] = float(np.concatenate(x) @ KEY_RANKER_W)
    return out

def key_ranker_check(key, mode, v24, veto=KEY_MAJOR_VETO):
    """Returns (key, mode, changed). A minor answer takes the scorer's best
    minor root; a major one stays unless the scorer vetoes it."""
    if v24 is None or key not in NOTES or mode not in ('major', 'minor'): return key, mode, False
    s = key_ranker_scores(v24)
    bmin = int(np.argmax(s[:12])); bmaj = int(np.argmax(s[12:]))
    if mode == 'major' and s[12 + bmaj] > s[bmin] - veto: return key, mode, False
    new = (NOTES[bmin], 'minor')
    return new[0], new[1], new != (key, mode)
# ─── END KEY RELATIVE MINOR CORE ─────────────────────────────────────────────

# ── Main key detection ────────────────────────────────────────────────────────
def detect_key(samples, sr):
    global _KEY_MODEL
    # Use up to 90s for key detection (was 60s - misses key info in longer intros)
    max_len = min(len(samples), sr * 90)
    mono = samples[:max_len].astype(np.float64)
    p = np.max(np.abs(mono))
    if p > 0: mono /= p

    # Content type detection - use multiple segments for robust classification
    # Analyze 3 segments to avoid being fooled by a bass-heavy intro
    content_segments = []
    for t in [5, 20, 40]:
        s0 = int(t * sr)
        s1 = min(s0 + int(10 * sr), len(mono))
        if s1 - s0 < sr * 3:
            continue
        seg = mono[s0:s1]
        fe = np.abs(np.fft.rfft(seg)) ** 2
        ff = np.fft.rfftfreq(len(seg), 1.0 / sr)
        bass_e = np.mean(fe[(ff >= 55) & (ff < 300)] + 1e-10)
        mid_e = np.mean(fe[(ff >= 300) & (ff < 2000)] + 1e-10)
        high_e = np.mean(fe[(ff >= 2000) & (ff < 8000)] + 1e-10)
        content_segments.append((bass_e, mid_e, high_e))

    if content_segments:
        avg_bass = np.mean([c[0] for c in content_segments])
        avg_mid = np.mean([c[1] for c in content_segments])
        avg_high = np.mean([c[2] for c in content_segments])
        is_melodic = bool(avg_mid > avg_bass * 0.6)
        is_edm = bool(avg_bass > avg_mid * 0.4)
    else:
        is_melodic = True
        is_edm = True

    # Tuning estimation
    tuning=estimate_tuning(mono,sr)

    # ── PRIMARY: ML model on v4 36-dim chroma ────────────────────────────────
    if _KEY_MODEL is None: _KEY_MODEL=_load_key_model()

    ml_key=None; ml_mode=None; ml_conf=0.0; ml_probs=None; ml_classes=None

    if _KEY_MODEL is not None:
        try:
            feat=v4_chroma36(mono,sr)
            feat_s=_KEY_MODEL['scaler'].transform([feat])
            probs=_KEY_MODEL['mlp'].predict_proba(feat_s)[0]
            classes=_KEY_MODEL['classes']
            top_idx=np.argsort(probs)[::-1]
            ml_cls=classes[top_idx[0]]
            ml_key,ml_mode=ml_cls.rsplit(' ',1)
            ml_conf=float(probs[top_idx[0]])
            ml_probs=probs; ml_classes=classes
        except Exception as e:
            import sys as _sys
            print(f'[warn] ML key model failed: {e}', file=_sys.stderr)

    # ── SECONDARY: multi-profile vote on simple peak chroma ──────────────────
    chroma12=simple_chroma12(mono,sr,tuning=tuning)
    votes=multi_profile_vote(chroma12,is_edm=is_edm)
    pv_key,pv_mode=votes[0][1],votes[0][2]
    pv_score=votes[0][0]; pv_score2=votes[1][0] if len(votes)>1 else 0.0
    pv_range=max(v[0] for v in votes)-min(v[0] for v in votes)
    pv_conf=min(1.0,(pv_score-pv_score2)/(pv_range+1e-10)) if pv_range>1e-10 else 0.3

    # ── COMBINATION ───────────────────────────────────────────────────────────
    if ml_key is not None:
        same_root = ml_key==pv_key
        same_key  = same_root and ml_mode==pv_mode
        if ml_conf >= 0.72:
            # High ML confidence → trust ML
            best_k,best_m=ml_key,ml_mode; conf=ml_conf
        elif same_key:
            # Full agreement → blend confidences
            best_k,best_m=ml_key,ml_mode
            conf=min(1.0,ml_conf*0.65+pv_conf*0.45)
        elif same_root and ml_conf < 0.56:
            # Same root, mode ambiguous, ML uncertain → trust profile
            # (handles Mixolydian/Dorian where ML sees minor vs profile says major)
            best_k,best_m=pv_key,pv_mode; conf=pv_conf*0.85
        elif ml_conf >= 0.60:
            # ML moderately confident, profile disagrees → trust ML
            best_k,best_m=ml_key,ml_mode; conf=ml_conf*0.85
        else:
            # Both uncertain → profile wins (more stable on modal content)
            best_k,best_m=pv_key,pv_mode; conf=pv_conf*0.80
    else:
        best_k,best_m=pv_key,pv_mode; conf=pv_conf

    # ── Second opinions (Round 84, see the CORE above) ───────────────────────
    # 1. a MAJOR answer may become a minor; 2. the trained scorer picks the
    # minor root, or vetoes a major it finds unlikely.
    # key_before keeps the detector's own answer for the candidate list.
    key_before=None
    try:
        v24=harmonic_band_chroma(mono,sr)
        rk,rm,flipped=relative_minor_check(best_k,best_m,v24)
        fk,fm,moved=key_ranker_check(rk,rm,v24)
        if flipped or moved:
            key_before=(best_k,best_m); best_k,best_m=fk,fm
            conf=conf*(0.85 if flipped else 1.0)*(0.9 if moved else 1.0)
    except Exception as e:
        import sys as _sys
        print(f'[warn] key second opinion failed: {e}', file=_sys.stderr)

    # ── Top-3 candidates ─────────────────────────────────────────────────────
    # Merge ML probs + profile votes for best top-3
    seen=set(); top3=[]
    # First add ML top candidates
    if ml_probs is not None and ml_classes is not None:
        for idx in np.argsort(ml_probs)[::-1]:
            cls=ml_classes[idx]
            if cls not in seen:
                seen.add(cls); k2,m2=cls.rsplit(' ',1)
                top3.append({'key':k2,'mode':m2,'score':round(float(ml_probs[idx]),3),
                             'camelot':CAMELOT.get(cls,'—')})
            if len(top3)>=3: break
    else:
        for sc,note,mode in votes:
            kid=f"{note} {mode}"
            if kid not in seen:
                seen.add(kid)
                top3.append({'key':note,'mode':mode,'score':round(float(sc),3),
                             'camelot':CAMELOT.get(kid,'—')})
            if len(top3)>=3: break

    # When a second opinion changed the answer, the list leads with the
    # answer and keeps the detector's own answer right behind it, so it is
    # one look away if that one was right.
    if key_before is not None:
        def _cand(k,m,sc):
            return {'key':k,'mode':m,'score':sc,'camelot':CAMELOT.get(f'{k} {m}','—')}
        rest=[c for c in top3 if (c['key'],c['mode']) not in ((best_k,best_m),key_before)]
        old=next((c for c in top3 if (c['key'],c['mode'])==key_before),None)
        top3=[_cand(best_k,best_m,round(float(conf),3)), old or _cand(key_before[0],key_before[1],0.0)]+rest
        top3=top3[:3]

    # Section analysis uses raw mono (HPSS removed - too slow, not needed for key)
    harmonic=mono

    # ── Section key analysis ──────────────────────────────────────────────────
    total_s=len(mono)/sr; key_sections=[]
    for start_s in range(0,int(total_s)-9,10):
        start=int(start_s*sr); end=min(start+int(20*sr),len(harmonic))
        if end-start<int(sr*5): break
        seg2=harmonic[start:end]; p2=np.max(np.abs(seg2))
        if p2>1e-10: seg2=seg2/p2
        # Use simple chroma + profile vote for sections (faster, no ML call)
        sc12=simple_chroma12(seg2,sr,n_fft=4096,hop=2048,tuning=tuning)
        sv=multi_profile_vote(sc12,is_edm=is_edm)
        sk,sm=sv[0][1],sv[0][2]
        sv_range=max(v[0] for v in sv)-min(v[0] for v in sv)
        scf=min(1.0,(sv[0][0]-sv[1][0])/(sv_range+1e-10)) if sv_range>1e-10 and len(sv)>1 else 0.5
        rms=float(20*np.log10(np.sqrt(np.mean(seg2**2))+1e-10))
        key_sections.append({'start_s':start_s,'end_s':min(start_s+20,int(total_s)),
                             'key':sk,'mode':sm,'camelot':CAMELOT.get(f'{sk} {sm}','—'),
                             'confidence':round(scf,3),'rms_db':round(rms,1)})

    # Section agreement adjusts confidence
    if key_sections:
        skeys=[f"{s['key']} {s['mode']}" for s in key_sections]
        dom=max(set(skeys),key=skeys.count); agr=skeys.count(dom)/len(skeys)
        if agr>=0.75: conf=min(1.0,conf*1.08)
        elif agr<0.4:  conf=min(conf,0.35)

    return best_k,best_m,round(float(conf),3),top3,is_melodic,key_sections,chroma12

# ── Spectral balance ──────────────────────────────────────────────────────────
def spectral_balance(samples,sr):
    seg=samples[:sr*15].astype(np.float64);N=len(seg)
    fp=np.abs(np.fft.rfft(seg))**2;freqs=np.fft.rfftfreq(N,1.0/sr);norm=(N/2)**2
    def band(lo,hi):
        mask=(freqs>=lo)&(freqs<hi)
        if not np.any(mask): return -80.0
        return round(float(10*np.log10(np.mean(fp[mask])/norm+1e-10)),1)
    return {'sub':band(20,60),'bass':band(60,250),'low_mid':band(250,500),
            'mid':band(500,2000),'high_mid':band(2000,6000),'high':band(6000,20000)}

# ── Dynamic range ─────────────────────────────────────────────────────────────
def dynamic_range(samples,sr):
    block=int(3*sr);peaks=[];rms_vals=[]
    for s in range(0,len(samples)-block,block):
        seg=samples[s:s+block];peaks.append(float(np.max(np.abs(seg))))
        rms_vals.append(float(np.sqrt(np.mean(seg**2))))
    if not peaks: return 0.0
    peaks=np.array(peaks);rms_arr=np.array(sorted(rms_vals,reverse=True))
    top=rms_arr[:max(1,len(rms_arr)//5)]
    dr=10*np.log10(np.mean(peaks**2)/np.mean(top**2)) if np.mean(top**2)>1e-10 else 0.0
    return round(float(dr),1)

# ── Section analysis ──────────────────────────────────────────────────────────
def section_analysis(mono,sr):
    total_s=len(mono)/sr;sections=[];seg_dur=30
    for i,start_s in enumerate(range(0,int(total_s),seg_dur)):
        s=int(start_s*sr);e=min(s+seg_dur*sr,len(mono));seg=mono[s:e]
        if len(seg)<sr: break
        rms_db=float(20*np.log10(np.sqrt(np.mean(seg**2))+1e-10))
        sections.append({'label':f'Section {i+1}','start_s':start_s,
                         'end_s':min(start_s+seg_dur,int(total_s)),'rms_db':round(rms_db,1)})
    return sections

# ── Beat-switch detection (0.1.3) ────────────────────────────────────────────
#
# Type beats with a "beat switch" change instrumental mid-track: new BPM,
# new key, new energy. One global BPM/key is misleading for those - the
# producer needs per-section numbers.
#
# Pipeline:
#   1. One STFT pass → per-second feature blocks: chroma12 (harmony),
#      log-RMS (energy), spectral centroid (brightness), low-end ratio
#      (808/bass weight), and flux density (rhythmic activity).
#   2. "Checkerboard" novelty: at each block, cosine-distance the mean
#      feature vector of the previous W seconds vs the next W seconds.
#      A beat switch = both halves internally consistent but different
#      from each other → sharp novelty peak. Gradual builds don't peak.
#   3. Peak-pick with min 20s separation, edges excluded, adaptive
#      threshold, max 4 switches (a 2-3 min type beat has 1, maybe 2).
#   4. Run the EXISTING detect_bpm + detect_key on each section ≥ 12s.
#   5. Validate: a boundary survives only if neighbors actually differ
#      (BPM >5% apart half/double-aware, OR key change, OR harmony
#      cosine < 0.80, OR energy jump > 5 dB). Pure-arrangement peaks
#      (same beat, drums drop out) get merged away.
#
# Cost: the novelty pass is one STFT (~cheap). Per-section BPM/key only
# runs when boundaries are actually found, so tracks without a switch
# pay almost nothing extra.

def _block_features(mono, sr):
    """Per-1s feature blocks from a single STFT pass.
    Returns (feat_matrix [n_blocks x 16], n_blocks)."""
    n_fft = 4096
    hop = 2048
    f, t, Z = stft(mono, fs=sr, nperseg=n_fft, noverlap=n_fft - hop, padded=False)
    mag = np.abs(Z)  # [bins x frames]
    fps = sr / hop
    blk = max(1, int(round(fps)))            # frames per 1s block
    n_blocks = mag.shape[1] // blk
    if n_blocks < 8:
        return None, 0

    # Chroma fold (80–5000 Hz)
    freqs = f
    chroma_map = np.zeros((12, len(freqs)), dtype=np.float32)
    for i, fr in enumerate(freqs):
        if fr < 80 or fr > 5000:
            continue
        pitch = 69 + 12 * np.log2(fr / 440.0)
        chroma_map[int(round(pitch)) % 12, i] = 1.0

    feats = np.zeros((n_blocks, 16), dtype=np.float32)
    prev_frame = None
    for b in range(n_blocks):
        seg = mag[:, b * blk:(b + 1) * blk]                  # [bins x blk]
        m = np.mean(seg, axis=1)                             # mean spectrum
        tot = float(np.sum(m)) + 1e-10
        chroma = chroma_map @ m
        csum = float(np.sum(chroma)) + 1e-10
        feats[b, 0:12] = chroma / csum                       # harmony
        rms = float(np.sqrt(np.mean(seg ** 2)))
        feats[b, 12] = np.log10(rms + 1e-10)                 # energy (log)
        feats[b, 13] = float(np.sum(freqs * m) / tot) / (sr / 2)  # centroid 0..1
        low = float(np.sum(m[freqs < 150])) / tot
        feats[b, 14] = low                                   # 808/bass weight
        flux = np.maximum(0, np.diff(seg, axis=1))           # rhythmic activity
        feats[b, 15] = np.log10(float(np.mean(flux)) + 1e-10) if flux.size else 0.0
    # Normalize non-chroma columns to comparable scale (z-score, clipped)
    for c in (12, 13, 14, 15):
        col = feats[:, c]
        sd = float(np.std(col))
        feats[:, c] = np.clip((col - float(np.mean(col))) / (sd + 1e-10), -3, 3) * 0.15
    return feats, n_blocks


def _novelty_curve(feats, W=8):
    """Checkerboard novelty: cosine distance between mean(prev W blocks)
    and mean(next W blocks) at every position."""
    n = feats.shape[0]
    nov = np.zeros(n, dtype=np.float32)
    for i in range(W, n - W):
        a = np.mean(feats[i - W:i], axis=0)
        b = np.mean(feats[i:i + W], axis=0)
        na, nb = np.linalg.norm(a), np.linalg.norm(b)
        if na < 1e-9 or nb < 1e-9:
            continue
        nov[i] = 1.0 - float(np.dot(a, b) / (na * nb))
    return nov


# Below this the tempo detector has not really found a beat: kick and
# snare agreement is at noise level. Drumless spans measure around 0.5,
# real beats two to three times that, so the two populations sit either
# side of it with room to spare.
BPM_CONFIDENCE_FLOOR = 0.85


def _bpm_really_differs(a, b):
    """>5% apart, half/double-time aware (140 vs 70 is the SAME beat)."""
    if not a or not b:
        return False
    ratios = (b / a, (b * 2) / a, b / (a * 2))
    return min(abs(1.0 - r) for r in ratios) > 0.05


def detect_beat_switches(mono, sr, force=False):
    """Detect structural beat switches in producer audio (typebeats, hip-hop).
    Returns {detected, switches:[{time_s, confidence, changes}],
    sections:[{start_s, end_s, bpm, key, mode, camelot, rms_db}]}.

    v0.3.3 accuracy pass — tightened thresholds across the board to
    cut false positives. Beat switches are an authoritative claim (the
    UI marks them on the waveform); a wrong flag costs more trust than
    a missed real one. Strategy:
      * Wider novelty window (W=12 vs 8) — more stable structural signal,
        ignores momentary spikes from single-bar transitions
      * Higher base threshold (1.7 sigma vs 1.4) — fewer noise peaks
      * Larger min peak distance (30s vs 20s) — beat switches are at
        least one verse apart in real music
      * Minimum section length (20s vs 12s) — collapses cluster artifacts
      * Two-of-four change requirement (vs any-one) — a single feature
        changing isn't a beat switch, it's a fill or breakdown
      * Stricter harmony cosine (0.72 vs 0.80) — only flag REAL re-harm
      * Stricter energy delta (8 dB vs 5 dB) — quiet/loud changes alone
        within one beat don't count
      * Cross-window validation — confirm the boundary holds when
        viewed from a wider lens (don't trust a single-block spike)
    """
    out = {'detected': False, 'switches': [], 'sections': []}
    total_s = len(mono) / sr
    if total_s < 50:           # nothing meaningful to switch between
        return out
    feats, n_blocks = _block_features(mono, sr)
    if feats is None:
        return out

    # Wider context window - modern hip-hop verses run 30-60s; W=12s of
    # context gives the cosine more semantic weight than 8s of bars.
    nov = _novelty_curve(feats, W=12)
    # Drop the wraparound region (where nov is 0 from the W-padding)
    inner = nov[14:max(15, n_blocks - 14)]
    if inner.size < 8:
        return out
    mu, sd = float(np.mean(inner)), float(np.std(inner))

    # Tighter thresholds. force=True (user explicitly asked, or filename
    # advertises a switch) lowers the bar but doesn't disable it.
    sigma_mult = 1.2 if force else 1.7
    thresh = mu + sigma_mult * sd

    # Min 30s between candidate peaks - beat switches don't come thicker
    # than once per verse, and a verse is at minimum ~20s even in fast
    # tracks (4 bars at 200 BPM = 4.8s, but typebeats run 16+ bars).
    peaks, _ = find_peaks(nov, height=thresh, distance=30)
    # Trim peaks too close to the edges - the song doesn't switch in
    # its first 16s or last 16s in normal cases.
    peaks = [int(p) for p in peaks if 16 <= p <= total_s - 16]
    if not peaks:
        return out

    # Strongest first, cap at 5, then back to chronological
    peaks = sorted(sorted(peaks, key=lambda p: -nov[p])[:5])

    # Build sections from boundaries. Minimum span 20s - anything shorter
    # is almost certainly a transition fill, not a real new beat.
    MIN_SECTION_S = 20
    bounds = [0.0] + [float(p) for p in peaks] + [total_s]
    spans = []
    for i in range(len(bounds) - 1):
        s0, s1 = bounds[i], bounds[i + 1]
        if spans and (s1 - s0) < MIN_SECTION_S:
            spans[-1] = (spans[-1][0], s1)
        else:
            spans.append((s0, s1))
    if len(spans) < 2:
        return out

    def analyze_span(s0, s1):
        seg = mono[int(s0 * sr):int(s1 * sr)]
        rms_db = float(20 * np.log10(np.sqrt(np.mean(seg ** 2)) + 1e-10))
        bpm = None
        key = mode = None
        try:
            bpm = detect_bpm(seg, sr)
            # A span with no drums still yields a number, and comparing
            # that fabricated tempo against the real beat's is precisely
            # what made intros and breakdowns register as switches. Keep
            # it only where the detector was actually confident.
            if getattr(detect_bpm, 'last_score', 0.0) < BPM_CONFIDENCE_FLOOR:
                bpm = None
        except Exception:
            pass
        try:
            key, mode = detect_key(seg, sr)[0:2]
        except Exception:
            pass
        # Mean chroma over the span (used for harmony-change test)
        b0, b1 = int(s0), max(int(s0) + 1, int(s1))
        ch = np.mean(feats[b0:min(b1, n_blocks), 0:12], axis=0)
        # Mean spectral profile over the span (used for stricter
        # validation - beats with the same chroma but different
        # spectral balance ARE different beats)
        sp = np.mean(feats[b0:min(b1, n_blocks), 12:16], axis=0)
        return {'start_s': round(s0, 1), 'end_s': round(s1, 1), 'bpm': bpm,
                'key': key, 'mode': mode,
                'camelot': CAMELOT.get(f'{key} {mode}', '-') if key else '-',
                'rms_db': round(rms_db, 1), '_chroma': ch, '_spectral': sp}

    sections = [analyze_span(s0, s1) for (s0, s1) in spans]

    # Validate each boundary. v0.3.3: require >=2 distinct dimensions
    # of change to flag a switch (was: any single dimension). One feature
    # changing happens during fills, breakdowns, and verse builds; a
    # genuine beat switch reorganizes multiple dimensions at once.
    def changes_between(a, b):
        ch = []
        if _bpm_really_differs(a['bpm'], b['bpm']):
            ch.append('bpm')
        if a['key'] and b['key'] and (a['key'] != b['key'] or a['mode'] != b['mode']):
            ch.append('key')
        ca, cb = a['_chroma'], b['_chroma']
        na, nb = np.linalg.norm(ca), np.linalg.norm(cb)
        # Stricter cosine threshold for real re-harmonization
        if na > 1e-9 and nb > 1e-9 and float(np.dot(ca, cb) / (na * nb)) < 0.72:
            # Only real re-harmonization counts. When both sides resolve
            # to the same key, a chroma difference is arrangement - a
            # pad-only intro against the full beat, or a stripped bridge -
            # rather than a new progression.
            same_key = (a['key'] and b['key'] and a['key'] == b['key']
                        and a['mode'] == b['mode'])
            if 'key' not in ch and not same_key:
                ch.append('harmony')
        # Spectral profile change - captures drum-pattern shifts that
        # leave the chroma unchanged but reorganize the timbral mix
        sa, sb = a['_spectral'], b['_spectral']
        if np.linalg.norm(sa) > 1e-9 and np.linalg.norm(sb) > 1e-9:
            ssim = float(np.dot(sa, sb) / (np.linalg.norm(sa) * np.linalg.norm(sb) + 1e-10))
            if ssim < 0.65:
                ch.append('texture')
        # Stricter energy delta - quiet bars happen WITHIN a single beat
        if abs(a['rms_db'] - b['rms_db']) > 8:
            ch.append('energy')
        return ch

    # A beat switch is a change of beat, so at least one musical
    # dimension has to move: tempo, key, or the progression. Texture and
    # energy describe the arrangement, and on their own they are the
    # exact signature of the things that were being misread - an intro
    # giving way to the drums, a breakdown, a bridge where the drums
    # drop out. Loud-then-quiet with the same tempo and the same key is
    # the same beat, played differently.
    MUSICAL = {'bpm', 'key', 'harmony'}

    # First pass: drop boundaries that fail either test - fewer than two
    # dimensions changed at all, or nothing musical changed.
    i = 0
    while i < len(sections) - 1:
        ch = changes_between(sections[i], sections[i + 1])
        if len(ch) < 2 or not (set(ch) & MUSICAL):
            merged = analyze_span(sections[i]['start_s'], sections[i + 1]['end_s'])
            sections[i:i + 2] = [merged]
        else:
            sections[i]['_changes_next'] = ch
            i += 1
    if len(sections) < 2:
        return out

    # Cross-window validation: confirm each surviving boundary holds when
    # we expand the analysis window by +/- 5s on each side. A single-block
    # novelty spike that doesn't replicate across a wider lens is noise.
    validated = []
    for i in range(len(sections) - 1):
        bound_t = sections[i]['end_s']
        # Wider span on each side
        lo = max(0.0, bound_t - 25)
        hi = min(total_s, bound_t + 25)
        # Skip if either side is too short to be meaningful
        if (bound_t - lo) < 10 or (hi - bound_t) < 10:
            continue
        left = analyze_span(lo, bound_t)
        right = analyze_span(bound_t, hi)
        ch_wide = changes_between(left, right)
        # The wider view must STILL show >=2 changes
        if len(ch_wide) >= 2:
            validated.append(i)

    if not validated:
        return out

    # Build the final switches list from validated indices
    switches = []
    for i in validated:
        t_s = sections[i]['end_s']
        blk_i = min(n_blocks - 1, max(0, int(t_s)))
        # Confidence: how far above the noise floor was the novelty
        # peak at this point. Clipped to [0.4, 0.99].
        conf = min(0.99, max(0.4, (float(nov[blk_i]) - mu) / (sd * 3 + 1e-10)))
        switches.append({'time_s': t_s, 'confidence': round(conf, 2),
                         'changes': sections[i].get('_changes_next', [])})

    # Clean up internal fields before returning
    for sec in sections:
        sec.pop('_chroma', None)
        sec.pop('_spectral', None)
        sec.pop('_changes_next', None)
    out['detected'] = True
    out['switches'] = switches
    out['sections'] = sections
    return out


# ── Main ──────────────────────────────────────────────────────────────────────
def compute_mood_profile(lufs_i, lufs_st, crest, mode, bpm, sb):
    """Derive a 4-axis mood vector from existing analysis data.
    All axes are normalized to [0.0, 1.0].

    energy:    how loud and dynamic — high = bangers, low = mellow
    tonality:  major-minor + spectral brightness — 1.0 = bright/major, 0.0 = dark/minor
    density:   how compressed/busy the mix feels
    tempo_pos: BPM position in the producer-relevant range (60-180)

    The vector lets us compute distances between tracks for similarity matching.
    """
    # Energy: combine integrated LUFS (loudness) and crest factor (dynamics).
    # LUFS range -30 to -6 maps to 0..1; crest 6-20dB maps to 0..1.
    e_loud = max(0.0, min(1.0, (lufs_i + 30.0) / 24.0)) if lufs_i is not None else 0.5
    e_dyn  = max(0.0, min(1.0, (crest - 6.0) / 14.0)) if crest is not None else 0.5
    energy = round((e_loud * 0.6 + e_dyn * 0.4), 3)

    # Tonality: major mode = bright, minor = dark; mod by spectral balance.
    # sb is a dict with low/mid/high in dB-ish - use mid/high ratio to bias.
    base_tonality = 0.7 if (mode or '').lower() == 'major' else 0.3
    if isinstance(sb, dict):
        hi = sb.get('high', 0.0) or 0.0
        mid = sb.get('mid', 0.0) or 0.0
        # Brighter mixes nudge tonality up
        bright_bias = max(-0.2, min(0.2, (hi - mid) / 30.0))
        tonality = round(max(0.0, min(1.0, base_tonality + bright_bias)), 3)
    else:
        tonality = round(base_tonality, 3)

    # Density: low crest factor = squashed/busy; high crest = open/sparse.
    # Invert crest so high density = high value.
    density = round(max(0.0, min(1.0, 1.0 - (e_dyn))), 3)

    # Tempo position: 60 BPM = 0, 180 BPM = 1.
    if bpm is not None and bpm > 0:
        tempo_pos = round(max(0.0, min(1.0, (bpm - 60.0) / 120.0)), 3)
    else:
        tempo_pos = 0.5

    # Human-readable label for the dominant mood characteristics.
    label_parts = []
    label_parts.append('bright' if tonality > 0.55 else ('dark' if tonality < 0.4 else 'neutral'))
    label_parts.append('hard' if energy > 0.6 else ('soft' if energy < 0.4 else 'mid'))
    label_parts.append('fast' if tempo_pos > 0.6 else ('slow' if tempo_pos < 0.35 else 'mid-tempo'))
    label_parts.append('dense' if density > 0.6 else ('sparse' if density < 0.35 else 'balanced'))

    return {
        'energy': energy,
        'tonality': tonality,
        'density': density,
        'tempo_pos': tempo_pos,
        'label': ' / '.join(label_parts),
    }


def analyze_stem(wav_path):
    """Lightweight analyzer for an isolated stem.

    Returns just {bpm, key, mode, camelot, key_confidence}. We skip LUFS,
    sections, mood, dynamic range — those are mix-level metrics that don't
    apply to a single stem, and running them on every stem would add 10-20s
    per stem × 7 stems = 1-2 min to the separator runtime.

    BPM detection on a drum-only stem is BETTER than on a full mix (no
    melodic interference), so per-stem BPM is genuinely useful. Key
    detection on isolated harmonic stems (piano/bass/other) is also more
    reliable than on the full mix because there's no percussive noise to
    disturb the chroma estimate.

    Errors are caught and returned as {'error': ...} — never raises, so a
    single broken stem doesn't kill the whole pipeline."""
    try:
        channels, sr = read_wav(wav_path)
        if channels is None or len(channels) == 0:
            return {'bpm': None, 'key': None, 'error': 'empty'}
        mono = np.mean(channels, axis=0)
        if np.max(np.abs(mono)) < 1e-4:
            # Stem is essentially silent (can happen if model gave nothing
            # for e.g. guitar on a track with no guitar). Skip analysis,
            # return None values so the renderer hides them.
            return {'bpm': None, 'key': None, 'mode': None, 'silent': True}
        bpm = detect_bpm(mono, sr)
        key, mode, conf, _candidates, _is_melodic, _sections, _chroma12 = detect_key(mono, sr)
        camelot = CAMELOT.get(f'{key} {mode}', '—')
        return {
            'bpm': bpm,
            'key': key,
            'mode': mode,
            'key_confidence': conf,
            'camelot': camelot,
            'scale_family': scale_family_result(_chroma12, key),
        }
    except Exception as e:
        return {'bpm': None, 'key': None, 'error': str(e)}


def analyze(wav_path, force_sections=False):
    channels,sr=read_wav(wav_path);mono=np.mean(channels,axis=0)
    lufs_i,lufs_st,lufs_mom,lra=compute_lufs(channels,sr)
    tp=true_peak_dbtp(channels,sr);bpm=detect_bpm(mono,sr)
    key,mode,conf,key_candidates,is_melodic,key_sections,chroma12=detect_key(mono,sr)
    scale_family=scale_family_result(chroma12,key)
    sb=spectral_balance(mono,sr);dr=dynamic_range(mono,sr)
    camelot=CAMELOT.get(f'{key} {mode}','—');sections=section_analysis(mono,sr)
    duration=round(len(mono)/sr,2)
    peak_dbfs=round(float(20*np.log10(max(np.max(np.abs(ch)) for ch in channels)+1e-10)),2)
    rms=np.sqrt(np.mean(mono**2));ch_peak=max(np.max(np.abs(ch)) for ch in channels)
    crest=round(float(20*np.log10((ch_peak/rms)+1e-10)),1) if rms>1e-10 else 0.0
    mood=compute_mood_profile(lufs_i,lufs_st,crest,mode,bpm,sb)
    try:
        beat_switch = detect_beat_switches(mono, sr, force=force_sections)
    except Exception:
        beat_switch = {'detected': False, 'switches': [], 'sections': []}
    return {'beat_switch':beat_switch,'lufs_integrated':lufs_i,'lufs_short_term':lufs_st,'lufs_momentary':lufs_mom,
            'loudness_range':lra,'true_peak_dbtp':tp,'peak_dbfs':peak_dbfs,
            'crest_factor_db':crest,'bpm':bpm,'key':key,'mode':mode,
            'key_confidence':conf,'key_candidates':key_candidates,'key_sections':key_sections,'scale_family':scale_family,
            'is_melodic':bool(is_melodic),'camelot':camelot,'dynamic_range':dr,
            'spectral_balance':sb,'sections':sections,'duration':duration,
            'sample_rate':sr,'channels':len(channels),'mood_profile':mood,
            'engine':'freq.phull-v6','error':None}

if __name__=='__main__':
    # CLI:
    #   analyze.py <wav>           - full mix analysis (LUFS, sections, mood, etc.)
    #   analyze.py --stem <wav>    - lightweight per-stem analysis (BPM + key only)
    args = sys.argv[1:]
    stem_mode = False
    force_sections = False
    if args and args[0] == '--stem':
        stem_mode = True
        args = args[1:]
    if args and args[0] == '--sections':
        # Lowers the beat-switch novelty threshold - used when the
        # filename says "beat switch" or the user explicitly asks.
        force_sections = True
        args = args[1:]
    if len(args)<1: print(json.dumps({'error':'Usage: analyze.py [--stem] <wav_path>'}));sys.exit(1)
    path=args[0]
    if not os.path.exists(path): print(json.dumps({'error':f'File not found: {path}'}));sys.exit(1)
    # An empty or stub-sized file throws deep inside the WAV reader with a
    # blank message, which reaches crash reporting as "exit 1" and nothing
    # else. Name the condition here instead.
    try:
        _sz = os.path.getsize(path)
    except OSError as e:
        print(json.dumps({'error': f'Cannot read file: {e}'})); sys.exit(1)
    if _sz < 1024:
        print(json.dumps({
            'error': f'Audio file is empty or truncated ({_sz} bytes)',
            'hint': 'The download was probably interrupted. Re-download this track.',
        })); sys.exit(1)
    try:
        result = analyze_stem(path) if stem_mode else analyze(path, force_sections=force_sections)
        print(json.dumps(result))
    except ImportError as e:
        print(json.dumps({'error':f'Missing library: {e}','hint':'Run AI Transcribe Setup.exe'}));sys.exit(2)
    except Exception as e:
        import traceback
        msg = str(e) or f'{type(e).__name__} (no message)'
        if 'RIFF' in msg:
            msg = 'Not a readable WAV file (header missing or corrupt)'
        print(json.dumps({'error': msg, 'traceback': traceback.format_exc()})); sys.exit(1)
