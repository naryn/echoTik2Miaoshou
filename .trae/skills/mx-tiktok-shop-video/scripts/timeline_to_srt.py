#!/usr/bin/env python3
"""Turn a gen_voice.py timeline into an SRT whose cues hug the real speech.

Usage:
    python3 timeline_to_srt.py voz.json voz.srt [--lead 0.03] [--hold 0.08] \
        [--min-dur 1.2] [--min-gap 0.05]

Cue start = speech start - lead, cue end = speech end + hold. A cue that would
display for less than --min-dur is extended, but never past the next cue. This is
the same rule `audit_srt.py` checks, so a PASS here means the burnt captions sit
exactly where the voice is.
"""
from __future__ import annotations

import argparse
import json
import sys


def ts(ms: int) -> str:
    """Format integer milliseconds — never round twice, or a 1.199 s cue is born."""
    if ms < 0:
        ms = 0
    h, ms = divmod(ms, 3600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("timeline")
    ap.add_argument("srt")
    # gen_voice.py already keeps 30 ms of guard before each cut, so anything more
    # than 0 here makes the cue arrive early enough to read as "out of sync".
    ap.add_argument("--lead", type=float, default=0.0, help="start this much before speech")
    ap.add_argument("--hold", type=float, default=0.08, help="keep the cue this long after speech")
    ap.add_argument("--min-dur", type=float, default=1.2)
    ap.add_argument("--min-gap", type=float, default=0.05, help="guaranteed blank between cues")
    a = ap.parse_args()

    data = json.load(open(a.timeline, encoding="utf-8"))
    rows = data["sentences"] if isinstance(data.get("sentences"), list) else data
    if not rows:
        sys.exit("timeline has no sentences")

    min_dur_ms = int(round(a.min_dur * 1000))
    min_gap_ms = int(round(a.min_gap * 1000))
    lead_ms, hold_ms = int(round(a.lead * 1000)), int(round(a.hold * 1000))

    # quantise to milliseconds first, then enforce the rules on the exact values
    # that go into the file — deciding on floats and formatting afterwards is what
    # produces cues that print as 1.20 s and fail the 1.2 s check.
    cues = [[max(0, int(round(r["start"] * 1000)) - lead_ms),
             int(round(r["end"] * 1000)) + hold_ms,
             r["text"].strip()] for r in rows]

    clipped = []
    for i, c in enumerate(cues):
        limit = cues[i + 1][0] - min_gap_ms if i + 1 < len(cues) else 1 << 60
        if c[1] - c[0] < min_dur_ms and c[0] + min_dur_ms <= limit:
            c[1] = c[0] + min_dur_ms
        if c[1] > limit:                     # never overlap the next cue
            c[1] = limit
            clipped.append(i + 1)

    out = [f"{i}\n{ts(s)} --> {ts(e)}\n{text}\n" for i, (s, e, text) in enumerate(cues, 1)]
    with open(a.srt, "w", encoding="utf-8", newline="\n") as fh:
        fh.write("\n".join(out))

    print(f"wrote {a.srt} ({len(cues)} cues, lead -{a.lead}s / hold +{a.hold}s)")
    for i, (s, e, _) in enumerate(cues, 1):
        print(f"  {i:>2} {s / 1000:6.2f}-{e / 1000:6.2f}  {(e - s) / 1000:5.2f}s")
    if clipped:
        print(f"[WARN] cues {clipped} could not reach {a.min_dur}s without touching the next "
              f"cue — the copy is too dense for this pacing. Lengthen --dur or cut words; "
              f"raising --min-gap would only make cues collide.")
    print(f"next: python3 audit_srt.py {data.get('audio', '<voice.wav>')} {a.srt}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
