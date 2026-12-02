#!/usr/bin/env python3
"""Convert an SRT into a styled ASS for burning onto vertical (9:16) video.

Re-wraps every cue to fit the safe width, so captions never overflow the frame.
"""
import argparse
import re

TIME_RE = re.compile(r"(\d{2}):(\d{2}):(\d{2})[,.](\d{3})")


def to_ass_time(ts: str) -> str:
    m = TIME_RE.search(ts.strip())
    if not m:
        raise ValueError(f"bad timestamp: {ts!r}")
    h, mi, s, ms = (int(x) for x in m.groups())
    return f"{h}:{mi:02d}:{s:02d}.{int(round(ms / 10)):02d}"


def wrap(text: str, max_chars: int) -> list[str]:
    words, lines, cur = text.split(), [], ""
    for w in words:
        cand = f"{cur} {w}".strip()
        if len(cand) <= max_chars or not cur:
            cur = cand
        else:
            lines.append(cur)
            cur = w
    if cur:
        lines.append(cur)
    return lines


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("srt")
    ap.add_argument("ass")
    ap.add_argument("--width", type=int, default=1080)
    ap.add_argument("--height", type=int, default=1920)
    # MSBlack is the name make_font.py stamps on the instanced weight; asking for
    # the variable family ("Montserrat") makes libass silently fall back.
    ap.add_argument("--font", default="MSBlack")
    ap.add_argument("--size", type=int, default=54)
    ap.add_argument("--margin-lr", type=int, default=90)
    ap.add_argument("--margin-v", type=int, default=290)
    ap.add_argument("--box-color", default="&H8C000000", help="ASS &HAABBGGRR translucent box")
    ap.add_argument("--no-box", action="store_true", help="outline only, no background box")
    ap.add_argument("--pad", type=int, default=10, help="box padding / outline width")
    args = ap.parse_args()

    style_border = "1" if args.no_box else "4"
    outline_colour = "&H00000000" if not args.no_box else "&H00000000"
    back_colour = "&H00000000" if args.no_box else args.box_color

    header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {args.width}
PlayResY: {args.height}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,{args.font},{args.size},&H00FFFFFF,&H00FFFFFF,{outline_colour},{back_colour},-1,0,0,0,100,100,0,0,{style_border},{args.pad},0,2,{args.margin_lr},{args.margin_lr},{args.margin_v},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"""

    # ~0.55 em average advance for a bold sans; keeps lines inside the margins
    max_chars = max(12, int((args.width - 2 * args.margin_lr) / (args.size * 0.55)))

    body = open(args.srt, encoding="utf-8-sig").read().replace("\r\n", "\n").strip()
    out, cues = [header], 0
    for block in re.split(r"\n\s*\n", body):
        rows = [r for r in block.split("\n") if r.strip()]
        if len(rows) < 3:
            continue
        times = [r for r in rows if "-->" in r]
        if not times:
            continue
        start, end = times[0].split("-->")
        text = " ".join(rows[rows.index(times[0]) + 1:]).strip()
        lines = wrap(text, max_chars)
        out.append(
            f"Dialogue: 0,{to_ass_time(start)},{to_ass_time(end)},Cap,,0,0,0,,"
            + "\\N".join(lines)
        )
        cues += 1

    with open(args.ass, "w", encoding="utf-8", newline="\n") as fh:
        fh.write("\n".join(out) + "\n")
    print(f"wrote {args.ass} ({cues} cues, max {max_chars} chars/line, {args.width}x{args.height})")


if __name__ == "__main__":
    main()
