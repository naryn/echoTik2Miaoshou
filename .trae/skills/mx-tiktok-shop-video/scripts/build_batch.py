#!/usr/bin/env python3
"""Batch-build many vertical videos from one directory of job folders.

Usage:
    python3 build_batch.py --jobs jobs/ --out output/batch [--dur 18] \
        [--bgm-shared music.mp3] [--bgm-gain 0.22] [--font MSBlack] [--dry-run]

Layout it expects (suffixes overridable):

    jobs/
      cocina-01/  video.mp4  voz.wav  voz.srt  [bgm.mp3]
      cocina-02/  video.mp4  voz.wav  voz.srt

Each job is handed to build_vertical.py; the target duration defaults to the
voice-over's own length, so a job folder never needs a duration file. Failures do
not stop the run — the summary lists them and the exit code is 1.

Runs serially on purpose: x264 already saturates the machine, and parallel jobs
only make per-job timing meaningless.
"""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))


def pick(folder: str, exts: tuple, prefer: tuple = (), skip: tuple = ()) -> str | None:
    """First file by extension, preferring semantic names and ignoring e.g. bgm.wav."""
    files = [f for f in sorted(os.listdir(folder))
             if f.lower().endswith(exts) and os.path.isfile(os.path.join(folder, f))
             and not f.lower().startswith(skip)]
    if not files:
        return None
    for p in prefer:
        for f in files:
            if f.lower().startswith(p):
                return os.path.join(folder, f)
    return os.path.join(folder, files[0])


def audio_duration(path: str) -> float:
    ff = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
    r = subprocess.run([ff, "-hide_banner", "-i", path], capture_output=True, text=True)
    import re
    m = re.search(r"Duration: (\d+):(\d+):(\d+\.\d+)", r.stderr)
    if not m:
        return 0.0
    return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--jobs", required=True, help="directory holding one folder per job")
    ap.add_argument("--out", required=True)
    ap.add_argument("--dur", type=float, default=0.0, help="0 = use the voice-over length")
    ap.add_argument("--size", default="1080x1920")
    ap.add_argument("--bgm-shared", default=None, help="BGM for every job unless the job has bgm.*")
    ap.add_argument("--bgm-gain", type=float, default=0.22)
    ap.add_argument("--font", default="MSBlack")
    ap.add_argument("--fontsdir", default="~/.local/share/mx-tiktok-fonts")
    ap.add_argument("--crf", type=int, default=18)
    ap.add_argument("--verify", action="store_true", help="run verify_deliverable.py per job")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    if not os.path.isdir(a.jobs):
        sys.exit(f"no such jobs dir: {a.jobs}")
    names = sorted(d for d in os.listdir(a.jobs)
                   if os.path.isdir(os.path.join(a.jobs, d)) and not d.startswith("."))
    if not names:
        sys.exit(f"{a.jobs} has no job subfolders")

    os.makedirs(a.out, exist_ok=True)
    rows, failed = [], []
    for name in names:
        job = os.path.join(a.jobs, name)
        video = pick(job, (".mp4", ".mov", ".m4v"), ("video", "source", "fuente"))
        audio = pick(job, (".wav",), ("voz", "voice", "audio"), skip=("bgm", "music"))
        srt = pick(job, (".srt",), ("voz", "voice", "audio", "sub"), skip=("bgm",))
        bgm = pick(job, (".mp3", ".m4a"), ("bgm", "music")) or a.bgm_shared or None

        missing = [n for n, v in (("video", video), ("wav", audio), ("srt", srt)) if not v]
        if missing:
            print(f"[SKIP] {name}: missing {', '.join(missing)}")
            failed.append((name, f"missing {', '.join(missing)}"))
            continue

        dur = a.dur or audio_duration(audio)
        if dur <= 0:
            print(f"[SKIP] {name}: cannot read voice duration")
            failed.append((name, "unreadable voice duration"))
            continue

        out = os.path.join(a.out, f"{name}.mp4")
        cmd = [sys.executable, os.path.join(HERE, "build_vertical.py"),
               "--video", video, "--audio", audio, "--srt", srt,
               "--out", out, "--dur", f"{dur:.3f}", "--size", a.size,
               "--font", a.font, "--fontsdir", a.fontsdir, "--crf", str(a.crf)]
        if bgm:
            cmd += ["--bgm", bgm, "--bgm-gain", str(a.bgm_gain)]

        print(f"\n=== {name}  {dur:.3f}s  bgm={'yes' if bgm else 'no'}")
        if a.dry_run:
            print("    " + " ".join(cmd))
            continue

        t0 = time.time()
        r = subprocess.run(cmd, capture_output=True, text=True)
        secs = time.time() - t0
        if r.returncode != 0:
            print(r.stdout[-800:] or r.stderr[-800:])
            failed.append((name, (r.stdout or r.stderr).strip().splitlines()[-1][:120]
                           if (r.stdout or r.stderr).strip() else "build failed"))
            continue
        print(f"    {r.stdout.strip()}  ({secs:.1f}s)")

        verified = "-"
        if a.verify:
            vr = subprocess.run([sys.executable, os.path.join(HERE, "verify_deliverable.py"),
                                 out, "--expect-dur", f"{dur:.3f}", "--expect-size", a.size],
                                capture_output=True, text=True)
            verified = "PASS" if vr.returncode == 0 else "FAIL"
            log = os.path.join(a.out, f"{name}.verify.txt")
            with open(log, "w") as fh:
                fh.write(vr.stdout + vr.stderr)
            if vr.returncode != 0:
                failed.append((name, f"verify {verified} -> {log}"))
        rows.append((name, f"{dur:.3f}s", f"{os.path.getsize(out) / 1e6:.1f}MB",
                     f"{secs:.1f}s", verified))

    if rows:
        print(f"\n{'job':<24} {'dur':>8} {'size':>8} {'build':>8} {'verify':>7}")
        for r in rows:
            print(f"{r[0]:<24} {r[1]:>8} {r[2]:>8} {r[3]:>8} {r[4]:>7}")
    if failed:
        print(f"\n{len(failed)} job(s) failed:")
        for n, why in failed:
            print(f"  {n}: {why}")
        return 1
    print(f"\nall {len(rows)} job(s) built -> {a.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
