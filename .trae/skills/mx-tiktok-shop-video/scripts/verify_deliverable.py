#!/usr/bin/env python3
"""Verify a delivered short video: geometry, duration, audio presence and level, decodability.

Prints a checklist plus N sampled frames for visual caption review.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

OC_FFMPEG = ("/Applications/OpenChatCut.app/Contents/Resources/app.asar.unpacked/"
             "node_modules/ffmpeg-static/ffmpeg")


def resolve(name: str) -> str:
    """Prefer PATH, fall back to the bundled ffmpeg-static build."""
    found = shutil.which(name)
    if found:
        return found
    if name == "ffmpeg" and os.path.exists(OC_FFMPEG):
        return OC_FFMPEG
    sib = os.path.join(os.path.dirname(OC_FFMPEG), name)
    if os.path.exists(sib):
        return sib
    sys.exit(f"{name} not found (install it, or install OpenChatCut for its bundle)")


FFMPEG = resolve("ffmpeg")
FFPROBE = resolve("ffprobe")


def probe(path: str) -> dict:
    return json.loads(subprocess.run(
        [FFPROBE, "-v", "error", "-show_format", "-show_streams", "-of", "json", path],
        capture_output=True, text=True, check=True).stdout)


def run(cmd: list[str]) -> str:
    p = subprocess.run(cmd, capture_output=True, text=True)
    return (p.stdout or "") + (p.stderr or "")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("video")
    ap.add_argument("--expect-dur", type=float, default=None)
    ap.add_argument("--expect-size", default=None, help="e.g. 1080x1920")
    ap.add_argument("--tol", type=float, default=0.2, help="duration tolerance in seconds")
    ap.add_argument("--frames", type=int, default=4)
    # must match the ceiling build_vertical.py aims for (-2.0 dBTP); a looser
    # default here would pass a file the mix chain considers unsafe
    ap.add_argument("--max-peak", type=float, default=-2.0, help="max allowed peak dBFS")
    args = ap.parse_args()

    info = probe(args.video)
    v = next((s for s in info["streams"] if s["codec_type"] == "video"), None)
    a = next((s for s in info["streams"] if s["codec_type"] == "audio"), None)
    dur = float(info["format"].get("duration", 0))
    ok = True

    def check(name: str, condition: bool, detail: str) -> None:
        nonlocal ok
        ok = ok and condition
        print(f"[{'PASS' if condition else 'FAIL'}] {name}: {detail}")

    if v is None:
        print("[FAIL] video stream missing")
        return 1
    check("video", True, f"{v['width']}x{v['height']} {v.get('r_frame_rate')} {v.get('codec_name')}")
    if args.expect_size:
        check("size", f"{v['width']}x{v['height']}" == args.expect_size, f"expect {args.expect_size}")
    if args.expect_dur:
        check("duration", abs(dur - args.expect_dur) <= args.tol, f"{dur:.3f}s vs {args.expect_dur}s")

    check("audio", a is not None, f"{a.get('codec_name')} {a.get('sample_rate')}Hz {a.get('channels')}ch" if a else "none")
    if a:
        vol = run([FFMPEG, "-hide_banner", "-nostats", "-i", args.video, "-map", "0:a",
                   "-af", "volumedetect", "-f", "null", "-"])
        mean = next((l.split(":")[-1].strip() for l in vol.splitlines() if "mean_volume" in l), "n/a")
        peak = next((l.split(":")[-1].strip() for l in vol.splitlines() if "max_volume" in l), "n/a")
        mean_db = float(mean.split()[0]) if mean.split()[0].lstrip("-").replace(".", "").isdigit() else None
        check("audio level", mean_db is not None and mean_db > -60,
              f"mean {mean}, peak {peak} (silent below -60 dB)")
        peak_db = float(peak.split()[0]) if peak.split()[0].lstrip("-").replace(".", "").isdigit() else None
        if peak_db is not None:
            # volumedetect quantises to 0.1 dB, so a mix that lands exactly on the
            # ceiling reports -2.0 and must not be failed for it
            check("headroom", peak_db <= args.max_peak + 0.1,
                  f"peak {peak_db} dBFS (must be <= {args.max_peak})")

    dec = subprocess.run([FFMPEG, "-v", "error", "-i", args.video, "-f", "null", "-"],
                         capture_output=True, text=True)
    check("decode", dec.returncode == 0 and not dec.stderr.strip(), dec.stderr.strip()[:120] or "clean")

    # per-video folder: a shared temp dir leaves frames from earlier runs that look
    # like they belong to this delivery
    outdir = Path(tempfile.gettempdir()) / f"verify_frames_{Path(args.video).stem}"
    if outdir.exists():
        shutil.rmtree(outdir, ignore_errors=True)
    outdir.mkdir(parents=True)
    for i in range(args.frames):
        t = dur * (i + 0.5) / args.frames
        dst = outdir / f"frame_{t:.2f}s.png"
        subprocess.run([FFMPEG, "-hide_banner", "-loglevel", "error", "-y", "-i", args.video,
                        "-ss", f"{t:.2f}", "-frames:v", "1", str(dst)], check=True)
    print(f"frames: {outdir}")

    print("RESULT:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
