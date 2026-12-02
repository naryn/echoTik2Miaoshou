#!/usr/bin/env python3
"""One-shot vertical build: crop detected content -> 9:16 -> burn ASS -> mix audio.

Usage:
    python3 build_vertical.py --video 123.mp4 --audio voz.wav --srt voz.srt \
        --out output/video_9x16.mp4 [--bgm track.mp3] [--bgm-gain 0.22] \
        [--font MSBlack --fontsdir ~/.local/share/mx-tiktok-fonts] [--dur 18]

What it does, in order:
 1. cropdetect the real content rectangle (sources are often vertical footage
    letterboxed inside a 16:9 container — cropping beats blur-padding).
 2. crop -> scale (cover) -> light unsharp -> burn ASS captions.
 3. mix voice (+ optional BGM at -13 dB) -> loudnorm -> limiter -> -1.5 dB.
 4. encode libx264 crf 18, AAC 192k, keep source fps, trim to --dur.

Notes:
 - ass/字幕 必须来自无字幕的原始画面；否则会出现双层重影。
 - BGM 短于成片时自动 loop。
"""
from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys
import tempfile

OC_FFMPEG = ("/Applications/OpenChatCut.app/Contents/Resources/app.asar.unpacked/"
             "node_modules/ffmpeg-static/ffmpeg")


def pick_ffmpeg() -> str:
    """Prefer a build with libass; Homebrew's often lacks it."""
    for cand in (shutil.which("ffmpeg"), OC_FFMPEG):
        if cand and os.path.exists(cand):
            out = subprocess.run([cand, "-hide_banner", "-filters"],
                                 capture_output=True, text=True).stdout
            if re.search(r"^\s*\S+\s+ass\s", out, re.M):
                return cand
    sys.exit("no ffmpeg with libass found (install one with --enable-libass)")


def probe_dur(ff: str, path: str) -> float:
    """Duration in seconds; works even when only ffmpeg (no ffprobe) is around."""
    fp = shutil.which("ffprobe")
    if fp:
        r = subprocess.run([fp, "-v", "error", "-show_entries", "format=duration",
                            "-of", "csv=p=0", path], capture_output=True, text=True)
        try:
            return float(r.stdout.strip())
        except ValueError:
            pass
    r = subprocess.run([ff, "-hide_banner", "-i", path], capture_output=True, text=True)
    m = re.search(r"Duration: (\d+):(\d+):(\d+\.\d+)", r.stderr)
    if not m:
        return 0.0
    return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))


def probe_fps(ff: str, path: str) -> str:
    fp = shutil.which("ffprobe")
    if fp:
        r = subprocess.run([fp, "-v", "error", "-select_streams", "v:0",
                            "-show_entries", "stream=r_frame_rate", "-of", "csv=p=0", path],
                           capture_output=True, text=True)
        if r.stdout.strip():
            return r.stdout.strip()
    r = subprocess.run([ff, "-hide_banner", "-i", path], capture_output=True, text=True)
    m = re.search(r"([\d.]+) fps", r.stderr)
    return f"{round(float(m.group(1)))}/1" if m else "30/1"


def detect_crop(ff: str, path: str, sample: float) -> str | None:
    r = subprocess.run([ff, "-hide_banner", "-i", path, "-vf",
                        "cropdetect=limit=24:round=2:reset=0", "-t", f"{sample}", "-f", "null", "-"],
                       capture_output=True, text=True)
    hits = re.findall(r"crop=(\d+:\d+:\d+:\d+)", r.stderr)
    if not hits:
        return None
    from collections import Counter
    return Counter(hits).most_common(1)[0][0]


def esc(path: str) -> str:
    for a, b in (("\\", r"\\"), (":", r"\:"), ("'", r"\'"),
                 ("[", r"\["), ("]", r"\]"), (",", r"\,")):
        path = path.replace(a, b)
    return path


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--video", required=True, help="clean source WITHOUT burned captions")
    ap.add_argument("--audio", required=True, help="voice-over WAV")
    ap.add_argument("--srt", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--dur", type=float, default=0.0, help="target duration (default: source)")
    ap.add_argument("--size", default="1080x1920")
    ap.add_argument("--bgm", default=None)
    ap.add_argument("--bgm-gain", type=float, default=0.22)
    ap.add_argument("--font", default="MSBlack")
    ap.add_argument("--fontsdir", default="~/.local/share/mx-tiktok-fonts")
    ap.add_argument("--crf", type=int, default=18)
    ap.add_argument("--keep-ass", action="store_true")
    a = ap.parse_args()

    ff = pick_ffmpeg()
    if a.bgm and not os.path.exists(a.bgm):
        # ffmpeg's own error here is buried in a filter graph dump
        sys.exit(f"missing BGM: {a.bgm}")
    W, H = (int(x) for x in a.size.lower().split("x"))
    dur = a.dur or probe_dur(ff, a.video)
    if dur <= 0:
        sys.exit("cannot determine duration")

    crop = detect_crop(ff, a.video, min(dur, 6.0))
    vf = []
    if crop:
        cw, ch, _, _ = (int(x) for x in crop.split(":"))
        if cw * H / ch <= W:  # content narrower than target -> cover scale
            vf.append(f"crop={crop}")
    vf += [f"scale={W}:{H}:force_original_aspect_ratio=increase:flags=lanczos",
           f"crop={W}:{H}", "unsharp=5:5:0.6"]

    fontsdir = os.path.expanduser(a.fontsdir)
    if not os.path.isdir(fontsdir):
        sys.exit(f"missing fontsdir {fontsdir} (run scripts/make_font.py)")
    tmp_ass = os.path.join(tempfile.gettempdir(), f"build_{os.getpid()}.ass")
    subprocess.run([sys.executable, os.path.join(os.path.dirname(__file__), "build_ass.py"),
                    a.srt, tmp_ass, "--width", str(W), "--height", str(H),
                    "--font", a.font], check=True)
    vf.append(f"ass=filename={esc(tmp_ass)}:fontsdir={esc(fontsdir)}")

    audio_in = ["-i", a.audio]
    if a.bgm:
        bgm_dur = probe_dur(ff, a.bgm)
        if 0 < bgm_dur < dur:
            audio_in += ["-stream_loop", "-1"]
        audio_in += ["-i", a.bgm]
        fc = (f"[1:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[vo];"
              f"[2:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,"
              f"atrim=0:{dur},volume={a.bgm_gain},"
              f"afade=t=in:st=0:d=0.6,afade=t=out:st={max(0, dur - 1.2):.3f}:d=1.2[bg];"
              f"[vo][bg]amix=inputs=2:duration=first:normalize=0[m];"
              f"[m]loudnorm=I=-14.5:TP=-1.5:LRA=11,alimiter=limit=0.891,volume=-1.5dB[a]")
    else:
        fc = ("[1:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,"
              "loudnorm=I=-14.5:TP=-1.5:LRA=11,alimiter=limit=0.891,volume=-1.5dB[a]")

    cmd = [ff, "-hide_banner", "-loglevel", "error", "-y",
           "-i", a.video] + audio_in + [
        "-filter_complex", ";".join([f"[0:v]{','.join(vf)}[v]"] + fc.split(";")),
        "-map", "[v]", "-map", "[a]",
        "-c:v", "libx264", "-crf", str(a.crf), "-preset", "medium",
        "-pix_fmt", "yuv420p", "-r", probe_fps(ff, a.video),
        "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
        "-t", f"{dur:.3f}", "-movflags", "+faststart", a.out]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        print(r.stderr[-1500:])
        return 1
    if not a.keep_ass:
        os.remove(tmp_ass)
    print(f"OK  {a.out}  {W}x{H}  {dur:.3f}s  crop={crop or 'none'}  "
          f"bgm={'yes %.2f' % a.bgm_gain if a.bgm else 'no'}  font={a.font}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
