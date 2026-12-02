#!/usr/bin/env python3
"""Audit an SRT against the real speech boundaries of its audio.

Usage:
    python3 audit_srt.py voz.wav voz.srt [--noise -40] [--min-dur 1.2]

Speech boundaries come from ffmpeg `silencedetect` (same detector used when the
timeline was built), so the numbers are consistent with the mix. Each cue is
matched to the speech segment it overlaps most; internal comma pauses stay
inside their cue instead of being treated as cue gaps.

Per cue it prints the SRT interval, the matched speech interval, both deltas,
display duration and the gap to the previous cue. Exit code 1 on any violation.
"""
import argparse
import re
import subprocess
import sys


def parse_srt(path):
    raw = open(path, encoding="utf-8-sig").read().replace("\r\n", "\n")
    cues = []
    for block in re.split(r"\n\s*\n", raw.strip()):
        lines = [l for l in block.strip().split("\n") if l.strip()]
        if len(lines) < 2 or "-->" not in lines[1]:
            continue
        m = re.match(r"(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)", lines[1])
        if not m:
            continue
        g = [int(x) for x in m.groups()]
        cues.append({
            "start": g[0] * 3600 + g[1] * 60 + g[2] + g[3] / 1000,
            "end": g[4] * 3600 + g[5] * 60 + g[6] + g[7] / 1000,
            "text": " ".join(lines[2:]),
        })
    return cues


def speech_segments(wav, noise_db, min_sil):
    r = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostats", "-i", wav,
         "-af", f"silencedetect=noise={noise_db}dB:d={min_sil}", "-f", "null", "-"],
        capture_output=True, text=True)
    log, dur = r.stderr, None
    for m in re.finditer(r"time=(\d+):(\d+):(\d+\.\d+)", log):
        dur = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
    sil = [(float(a), float(b)) for a, b in
           re.findall(r"silence_start: ([\d.]+).*?silence_end: ([\d.]+)", log, re.S)]
    if dur is None:
        sys.exit("could not read duration from ffmpeg output")
    segs, cur = [], 0.0
    for s, e in sorted(sil):
        if s - cur > 0.02:
            segs.append((cur, s))
        cur = max(cur, e)
    if dur - cur > 0.02:
        segs.append((cur, dur))
    return segs, dur, log


def audit(wav, srt, noise_db, min_dur, min_sil):
    segs, total, raw = speech_segments(wav, noise_db, min_sil)
    cues = parse_srt(srt)
    print(f"audio {total:.3f}s | speech segments {len(segs)} | cues {len(cues)} | "
          f"silencedetect noise={noise_db}dB d={min_sil}s")
    print(f"{'#':>2} {'srt':>15} {'speech':>15} {'d_start':>8} {'d_end':>7} {'dur':>6} {'gap':>6}")
    problems, prev_end = [], None
    # pass 1: assign every speech segment to the cue it overlaps most
    owner = {}
    for idx, s in enumerate(segs):
        best, best_ov = None, 0.0
        for ci, c in enumerate(cues):
            ov = min(s[1], c["end"] + 0.20) - max(s[0], c["start"] - 0.20)
            if ov > best_ov:
                best, best_ov = ci, ov
        if best is not None:
            owner.setdefault(best, []).append(idx)

    for ci, c in enumerate(cues):
        i = ci + 1
        mine = owner.get(ci, [])
        if not mine:
            problems.append(f"cue {i}: no speech matched")
            print(f"{i:>2} {c['start']:6.2f}-{c['end']:6.2f}  (no match)")
            prev_end = c["end"]
            continue
        sp_start = min(segs[k][0] for k in mine)
        sp_end = max(segs[k][1] for k in mine)
        d_start, d_end = c["start"] - sp_start, c["end"] - sp_end
        dur = c["end"] - c["start"]
        gap = "" if prev_end is None else f"{c['start'] - prev_end:6.2f}"
        print(f"{i:>2} {c['start']:6.2f}-{c['end']:6.2f} {sp_start:6.2f}-{sp_end:6.2f} "
              f"{d_start:+8.2f} {d_end:+7.2f} {dur:6.2f} {gap:>6}")
        # Epsilon guards: 3.836 - 2.636 is 1.1999999999999997 in binary floats, and
        # a cue that is exactly 1.200 s must not be reported as too short.
        EPS = 1e-6
        if not -0.10 - EPS <= d_start <= 0.25 + EPS:
            problems.append(f"cue {i}: starts {d_start:+.2f}s off speech (want -0.10..+0.25)")
        if not -0.12 - EPS <= d_end <= 0.35 + EPS:
            problems.append(f"cue {i}: ends {d_end:+.2f}s from speech end (want -0.12..+0.35)")
        if dur < min_dur - EPS:
            problems.append(f"cue {i}: displayed only {dur:.2f}s (<{min_dur}s)")
        if prev_end is not None and c["start"] < prev_end - 0.01:
            problems.append(f"cue {i}: overlaps previous cue")
        prev_end = c["end"]
    print()
    if problems:
        for p in problems:
            print("FAIL", p)
        return 1
    print("RESULT: PASS — every cue covers its speech, no overlap, readable durations")
    return 0


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("wav")
    ap.add_argument("srt")
    ap.add_argument("--noise", type=float, default=-40)
    ap.add_argument("--min-sil", type=float, default=0.08)
    ap.add_argument("--min-dur", type=float, default=1.2)
    a = ap.parse_args()
    sys.exit(audit(a.wav, a.srt, a.noise, a.min_dur, a.min_sil))
