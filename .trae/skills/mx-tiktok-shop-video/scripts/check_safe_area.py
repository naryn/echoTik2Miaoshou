#!/usr/bin/env python3
"""Check that burnt captions stay inside the TikTok vertical safe area.

Usage:
    python3 check_safe_area.py captions.ass [--srt voz.srt] [--size 1080x1920] \
        [--dur 18] [--preview /tmp/safe]

Method: the ASS is rendered over pure black at the midpoint of every cue (or N
uniform frames when no SRT is given), and the lit-pixel bounding box is measured.
Rendering only the captions — instead of diffing two encodes of real footage —
means the result is exact and free of false positives from white products.

Zones TikTok's own UI covers, as fractions of the frame:

    top      0 .. 6.8%      username / search bar
    bottom   88.5% .. 100%  caption, CTA button, music ticker
    rail     83.3..100% x, 43%..86% y   like / comment / share column

Exit code 1 if any cue's text box touches a zone or the frame edge.
"""
from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys

OC_FFMPEG = ("/Applications/OpenChatCut.app/Contents/Resources/app.asar.unpacked/"
             "node_modules/ffmpeg-static/ffmpeg")


def find_ffmpeg() -> str:
    """Need `ass`, so require libass (Homebrew builds often ship without it)."""
    import shutil
    for cand in (shutil.which("ffmpeg"), OC_FFMPEG, "/opt/homebrew/bin/ffmpeg"):
        if cand and os.path.exists(cand):
            out = subprocess.run([cand, "-hide_banner", "-filters"],
                                 capture_output=True, text=True).stdout
            if re.search(r"^\s*\S+\s+ass\s", out, re.M):
                return cand
    sys.exit("no ffmpeg with libass found")


def cue_times(srt: str) -> list[tuple[float, float]]:
    raw = open(srt, encoding="utf-8-sig").read().replace("\r\n", "\n")
    out = []
    for m in re.finditer(r"(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)", raw):
        g = [int(x) for x in m.groups()]
        s = g[0] * 3600 + g[1] * 60 + g[2] + g[3] / 1000
        e = g[4] * 3600 + g[5] * 60 + g[6] + g[7] / 1000
        out.append((s, e))
    return out


def bbox(ff: str, ass: str, fontsdir: str, w: int, h: int, t: float,
         thresh: int) -> tuple[int, int, int, int] | None:
    """Bounding box of lit pixels in one rendered caption frame."""
    vf = f"ass=filename={ass}:fontsdir={fontsdir},format=gray"
    # `-ss` must come AFTER `-i`, otherwise PTS is reset and libass draws nothing.
    # The colour source is left unbounded so that seeking past 1 s still yields a frame.
    r = subprocess.run([ff, "-hide_banner", "-loglevel", "error",
                        "-f", "lavfi", "-i", f"color=c=black:s={w}x{h}:r=30",
                        "-ss", f"{t:.3f}", "-vf", vf,
                        "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
                       capture_output=True)
    data = r.stdout if len(r.stdout) >= w * h else b""
    if not data:
        return None
    x0, x1, y0, y1 = w, -1, h, -1
    for y in range(h):
        row = data[y * w:(y + 1) * w]
        if max(row) <= thresh:
            continue
        if y < y0:
            y0 = y
        y1 = y
        lo = next(x for x in range(w) if row[x] > thresh)
        hi = w - 1 - next(x for x in range(w) if row[w - 1 - x] > thresh)
        x0, x1 = min(x0, lo), max(x1, hi)
    if x1 < 0:
        return None
    return x0, y0, x1, y1


def zones(w: int, h: int, top: float, bottom: float,
          rail: float, rail_top: float, rail_bottom: float):
    return [
        ("top bar", 0, 0, w - 1, int(h * top)),
        ("bottom ui", 0, int(h * (1 - bottom)), w - 1, h - 1),
        ("right rail", int(w * (1 - rail)), int(h * rail_top), w - 1, int(h * rail_bottom)),
    ]


def hit(box, z) -> bool:
    _, x0, y0, x1, y1 = z
    bx0, by0, bx1, by1 = box
    return not (bx1 < x0 or bx0 > x1 or by1 < y0 or by0 > y1)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("ass")
    ap.add_argument("--srt", default=None, help="sample at cue midpoints instead of uniform")
    ap.add_argument("--size", default="1080x1920")
    ap.add_argument("--dur", type=float, default=18.0)
    ap.add_argument("--frames", type=int, default=8)
    ap.add_argument("--fontsdir", default="~/.local/share/mx-tiktok-fonts")
    ap.add_argument("--thresh", type=int, default=40, help="lit-pixel threshold 0-255")
    ap.add_argument("--pad", type=int, default=12, help="caption box padding added to bbox")
    ap.add_argument("--edge", type=int, default=8, help="minimum margin to the frame edge")
    ap.add_argument("--top", type=float, default=0.068)
    ap.add_argument("--bottom", type=float, default=0.115)
    ap.add_argument("--rail", type=float, default=0.167)
    ap.add_argument("--rail-top", type=float, default=0.43)
    ap.add_argument("--rail-bottom", type=float, default=0.86)
    ap.add_argument("--preview", default=None, help="dir for PNGs with the safe area outlined")
    a = ap.parse_args()

    ff = find_ffmpeg()
    W, H = (int(x) for x in a.size.lower().split("x"))
    fontsdir = os.path.expanduser(a.fontsdir)
    ass = os.path.abspath(a.ass)
    if not os.path.exists(ass):
        sys.exit(f"missing {ass}")

    if a.srt:
        times = [(s + e) / 2 for s, e in cue_times(a.srt)] or [a.dur / 2]
    else:
        times = [a.dur * (i + 0.5) / a.frames for i in range(a.frames)]

    zs = zones(W, H, a.top, a.bottom, a.rail, a.rail_top, a.rail_bottom)
    print(f"frame {W}x{H} | sampled {len(times)} frames | fontsdir {fontsdir}")
    for name, x0, y0, x1, y1 in zs:
        print(f"  blocked: {name:<10} x {x0}..{x1}  y {y0}..{y1}")

    ok, problems, boxes = True, [], []
    for t in times:
        b = bbox(ff, ass, fontsdir, W, H, t, a.thresh)
        if b is None:
            print(f"[FAIL] {t:6.2f}s  no caption pixels — nothing was burnt")
            ok = False
            problems.append(f"{t:.2f}s: empty caption frame")
            continue
        x0, y0, x1, y1 = b
        box = (max(0, x0 - a.pad), max(0, y0 - a.pad),
               min(W - 1, x1 + a.pad), min(H - 1, y1 + a.pad))
        boxes.append((t, box))
        bad = [n for n, *z in zs if hit(box, (n, *z))]
        edge = box[0] < a.edge or box[1] < a.edge or box[2] > W - 1 - a.edge or box[3] > H - 1 - a.edge
        tag = "PASS" if not bad and not edge else "FAIL"
        if tag == "FAIL":
            ok = False
            if bad:
                problems.append(f"{t:.2f}s: caption enters {', '.join(bad)}")
            if edge:
                problems.append(f"{t:.2f}s: caption within {a.edge}px of the frame edge")
        print(f"[{tag}] {t:6.2f}s  caption box x {box[0]}..{box[2]}  y {box[1]}..{box[3]}"
              f"{'  <-- ' + ', '.join(bad) if bad else ''}")

    if a.preview and boxes:
        os.makedirs(a.preview, exist_ok=True)
        for t, box in boxes:
            dst = os.path.join(a.preview, f"safe_{t:05.2f}s.png")
            draw = ",".join(
                f"drawbox=x={x0}:y={y0}:w={x1 - x0}:h={y1 - y0}:color=red@0.9:t=3"
                for _, x0, y0, x1, y1 in zs)
            subprocess.run([ff, "-hide_banner", "-loglevel", "error", "-y",
                            "-f", "lavfi", "-i", f"color=c=black:s={W}x{H}:r=30",
                            "-ss", f"{t:.3f}",
                            "-vf", f"ass=filename={ass}:fontsdir={fontsdir},{draw}",
                            "-frames:v", "1", dst], check=False)
        print(f"preview: {a.preview}  (red = blocked zones)")

    print()
    if problems:
        for p in problems:
            print("FAIL", p)
        print("RESULT: FAIL")
        return 1
    print("RESULT: PASS — every caption sits inside the TikTok safe area")
    return 0


if __name__ == "__main__":
    sys.exit(main())
