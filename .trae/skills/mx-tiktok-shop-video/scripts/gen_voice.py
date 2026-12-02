#!/usr/bin/env python3
"""Sentence-by-sentence TTS -> exact-length voice-over WAV + timeline JSON.

Usage:
    python3 gen_voice.py --text script.txt --out output/voz_es_mx_18s.wav \
        --voice-id <id> [--dur 18] [--lang es] [--timeline output/voz.json]

Why per-sentence: a single-shot synthesis joins sentences together, so
`silencedetect` cannot find the boundaries and the length cannot be compressed
to the target. Synthesising each line separately gives natural final falls, exact
per-sentence timings, and a timeline the SRT can be derived from.

Length is solved by *pause distribution*, never by speed change:

    g = (target - head - tail - sum(speech)) / (N - 1)

Everything is sample-accurate: the WAV is assembled with the `wave` module, not
with a shell concat, so the final frame count matches the target exactly.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.request
import uuid
import wave

BASE = "http://127.0.0.1:8766"


def find_ffmpeg() -> str:
    """Any ffmpeg works here (only silencedetect is used, no libass needed)."""
    import shutil
    for cand in (shutil.which("ffmpeg"),
                 "/opt/homebrew/bin/ffmpeg",
                 "/usr/local/bin/ffmpeg"):
        if cand and os.path.exists(cand):
            return cand
    sys.exit("ffmpeg not found in PATH")


def read_script(path: str) -> list[str]:
    """One sentence per line; blank lines and '#' comments are ignored."""
    out = []
    for line in open(path, encoding="utf-8-sig").read().splitlines():
        s = line.strip()
        if s and not s.startswith("#"):
            out.append(s)
    return out


def tts_clone(text: str, voice_id: str, lang: str, cfg: float,
              steps: int, seed: int | None) -> bytes:
    """POST multipart to /v1/tts/clone without any third-party HTTP client.

    VoxCPM2 0.1.x answers `clone` with a *job envelope* (`{"job_id":..., "audio":
    {"url": "/v1/jobs/<id>/audio"}}`), not with WAV bytes — newer builds may still
    stream the file directly, so both shapes are accepted here. Long sentences can
    also come back as `status: pending`, hence the poll loop.
    """
    boundary = "----" + uuid.uuid4().hex
    fields = {"text": text, "voice_id": voice_id, "language": lang,
              "cfg_value": str(cfg), "inference_timesteps": str(steps),
              "normalize": "false", "format": "wav"}
    if seed is not None:
        fields["seed"] = str(seed)
    body = b""
    for k, v in fields.items():
        body += (f"--{boundary}\r\nContent-Disposition: form-data; "
                 f"name=\"{k}\"\r\n\r\n{v}\r\n").encode()
    body += f"--{boundary}--\r\n".encode()

    req = urllib.request.Request(
        f"{BASE}/v1/tts/clone", data=body, method="POST",
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    with urllib.request.urlopen(req, timeout=300) as r:
        raw = r.read()
    if raw[:4] == b"RIFF":
        return raw

    try:
        meta = json.loads(raw)
    except ValueError:
        sys.exit(f"unexpected TTS response: {raw[:160]!r}")
    jid = meta.get("job_id")
    status = meta.get("status")
    for _ in range(1200):
        if status in ("completed", "success", "done"):
            break
        if status in ("failed", "error", "cancelled"):
            sys.exit(f"TTS job {jid} {status}: {json.dumps(meta)[:200]}")
        time.sleep(0.5)
        with urllib.request.urlopen(f"{BASE}/v1/jobs/{jid}", timeout=30) as r:
            meta = json.loads(r.read())
        status = meta.get("status")
    else:
        sys.exit(f"TTS job {jid} still {status} after 600s")

    url = (meta.get("audio") or {}).get("url") or f"/v1/jobs/{jid}/audio"
    with urllib.request.urlopen(f"{BASE}{url}", timeout=60) as r:
        return r.read()


def speech_bounds(ff: str, path: str, noise: float = -40.0,
                  min_sil: float = 0.08) -> tuple[float, float, float]:
    """First/last audible sample, using the same detector as audit_srt.py.

    Only leading/trailing silence matters for a single-sentence clip, so the
    'comma pause gets glued' problem that hits multi-sentence audio does not
    apply here.
    """
    r = subprocess.run([ff, "-hide_banner", "-nostats", "-i", path, "-af",
                        f"silencedetect=noise={noise}dB:d={min_sil}",
                        "-f", "null", "-"], capture_output=True, text=True)
    log = r.stderr
    dur = 0.0
    for m in re.finditer(r"time=(\d+):(\d+):(\d+\.\d+)", log):
        dur = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
    if dur <= 0:
        with wave.open(path) as w:
            dur = w.getnframes() / w.getframerate()

    sil, cur = [], None
    for kind, val in re.findall(r"silence_(start|end): (-?[\d.]+)", log):
        v = float(val)
        if kind == "start":
            cur = max(0.0, v)
        elif cur is not None:
            sil.append((cur, v))
            cur = None
    if cur is not None:
        sil.append((cur, dur))

    start = sil[0][1] if sil and sil[0][0] <= 0.02 else 0.0
    end = sil[-1][0] if sil and sil[-1][1] >= dur - 0.02 else dur
    if end - start <= 0.05:          # detector found nothing usable
        start, end = 0.0, dur
    return start, end, dur


def read_pcm(path: str) -> tuple[bytes, int, int]:
    with wave.open(path) as w:
        if w.getsampwidth() != 2:
            sys.exit(f"{path}: only 16-bit PCM supported (got {w.getsampwidth() * 8}-bit)")
        return w.readframes(w.getnframes()), w.getframerate(), w.getnchannels()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--text", required=True, help="one sentence per line, '#' = comment")
    ap.add_argument("--out", required=True, help="output WAV")
    ap.add_argument("--voice-id", default=None, help="id from GET /v1/voices")
    ap.add_argument("--lang", default="es")
    ap.add_argument("--dur", type=float, default=0.0, help="target duration (0 = natural)")
    ap.add_argument("--head", type=float, default=0.15)
    ap.add_argument("--tail", type=float, default=0.25)
    ap.add_argument("--gap", type=float, default=0.20, help="fallback gap when --dur=0")
    ap.add_argument("--cfg", type=float, default=2.0)
    ap.add_argument("--steps", type=int, default=10)
    ap.add_argument("--seed", type=int, default=None)
    ap.add_argument("--guard", type=float, default=0.03, help="keep this much around each cut")
    ap.add_argument("--noise", type=float, default=-40.0, help="silencedetect threshold (dB)")
    ap.add_argument("--timeline", default=None, help="default: <out>.json")
    ap.add_argument("--keep-segments", action="store_true")
    a = ap.parse_args()

    lines = read_script(a.text)
    if not lines:
        sys.exit(f"{a.text}: no sentences")
    if not a.voice_id:
        sys.exit("--voice-id required (pick one from GET /v1/voices)")
    ff = find_ffmpeg()

    segdir = tempfile.mkdtemp(prefix="tts_seg_")
    segs = []   # (text, pcm_bytes, n_frames, sr, ch, raw_dur)
    for i, text in enumerate(lines, 1):
        raw = tts_clone(text, a.voice_id, a.lang, a.cfg, a.steps, a.seed)
        if not raw[:4] == b"RIFF":
            sys.exit(f"sentence {i}: response is not a WAV ({raw[:80]!r})")
        p = os.path.join(segdir, f"{i:02d}.wav")
        with open(p, "wb") as fh:
            fh.write(raw)
        s, e, d = speech_bounds(ff, p, a.noise)
        s, e = max(0.0, s - a.guard), min(d, e + a.guard)
        pcm, sr, ch = read_pcm(p)
        f0, f1 = int(round(s * sr)), int(round(e * sr))
        segs.append({"i": i, "text": text,
                     "pcm": pcm[f0 * ch * 2:f1 * ch * 2],
                     "frames": f1 - f0, "sr": sr, "ch": ch,
                     "raw_dur": d, "cut": [s, e]})
        print(f"  {i:>2}. {d:5.2f}s -> speech {s:5.2f}-{e:5.2f}  "
              f"{len(text.split()):2d}w  {text[:52]}")

    srs = {s["sr"] for s in segs}
    chs = {s["ch"] for s in segs}
    if len(srs) != 1 or len(chs) != 1:
        sys.exit(f"inconsistent segment format: {srs} / {chs}")
    sr, ch = srs.pop(), chs.pop()

    n = len(segs)
    total_speech = sum(s["frames"] for s in segs) / sr
    total_frames = int(round(a.dur * sr)) if a.dur > 0 else None

    if total_frames is None:
        h_f, g_f, t_f = int(round(a.head * sr)), int(round(a.gap * sr)), int(round(a.tail * sr))
        gap_s = a.gap
    else:
        h_f = int(round(a.head * sr))
        t_f = int(round(a.tail * sr))
        rest = total_frames - h_f - t_f - sum(s["frames"] for s in segs)
        if n == 1:
            g_f, gap_s = 0, 0.0
            t_f += rest
        elif rest < 0:
            g_f, gap_s = 0, 0.0
            print(f"[FAIL] speech alone is {total_speech:.2f}s > target {a.dur:.2f}s "
                  f"minus head/tail — shorten the copy (do NOT use atempo)")
            return 1
        else:
            g_f = rest // (n - 1)
            gap_s = g_f / sr
        # hand the sub-sample remainder to the tail so the frame count is exact
        t_f = total_frames - h_f - sum(s["frames"] for s in segs) - g_f * max(0, n - 1)
        if t_f < 0:
            t_f = 0

    if n > 1 and not (0.10 <= gap_s <= 0.45):
        print(f"[WARN] solved gap {gap_s:.3f}s is outside 0.10-0.45s — "
              f"copy length does not fit {a.dur}s cleanly")

    # ---- assemble sample-accurately ----
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    silence = b"\x00\x00" * ch
    pos, timeline = h_f, []
    with wave.open(a.out, "wb") as w:
        w.setnchannels(ch)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(silence * h_f)
        for idx, s in enumerate(segs):
            w.writeframes(s["pcm"])
            start_s = pos / sr
            end_s = (pos + s["frames"]) / sr
            timeline.append({"i": s["i"], "text": s["text"],
                             "words": len(s["text"].split()),
                             "start": round(start_s, 4), "end": round(end_s, 4),
                             "raw_duration": round(s["raw_dur"], 4)})
            pos += s["frames"]
            if idx < n - 1:
                w.writeframes(silence * g_f)
                pos += g_f
        w.writeframes(silence * t_f)
        pos += t_f

    out_dur = pos / sr
    tl_path = a.timeline or (os.path.splitext(a.out)[0] + ".json")
    json.dump({"audio": os.path.abspath(a.out), "duration": round(out_dur, 4),
               "sample_rate": sr, "channels": ch, "count": n,
               "head": a.head, "gap": round(gap_s, 4), "tail": round(t_f / sr, 4),
               "speech_total": round(total_speech, 4),
               "voice_id": a.voice_id, "language": a.lang,
               "cfg": a.cfg, "steps": a.steps, "seed": a.seed,
               "sentences": timeline},
              open(tl_path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)

    print(f"\nOK  {a.out}  {out_dur:.3f}s  {sr}Hz {ch}ch  "
          f"speech={total_speech:.3f}s  head={a.head} gap={gap_s:.4f} tail={a.tail}")
    print(f"    timeline -> {tl_path}   (next: timeline_to_srt.py, then audit_srt.py)")
    if a.dur > 0 and abs(out_dur - a.dur) > 0.001:
        print(f"[FAIL] duration {out_dur:.4f}s != target {a.dur:.4f}s")
        return 1
    if not a.keep_segments:
        import shutil
        shutil.rmtree(segdir, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
