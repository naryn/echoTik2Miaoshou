#!/usr/bin/env python3
"""Materialise a static, uniquely-named weight of a Google variable font.

libass picks fonts by family name; after instancing a variable font we must give
the static file a unique family so it cannot collide with the variable family
already installed. Output goes to a stable directory (not /tmp, which is wiped on
reboot).

Usage:
    python3 make_font.py [--family montserrat] [--weight 800] [--name MSBlack]
                         [--dir ~/.local/share/mx-tiktok-fonts]

Then burn with: ass=captions.ass:fontsdir=<dir>
and set the ASS style Fontname to <name>.
"""
import argparse
import os
import shutil
import subprocess
import sys
import urllib.request

REQUIRED = "áéíóúüñÁÉÍÓÚÜÑ¿¡"
GOOGLE = ("https://raw.githubusercontent.com/google/fonts/main/ofl/"
          "{family}/{Family}%5Bwght%5D.ttf")


def main() -> int:
    try:
        import fontTools  # noqa: F401
    except ImportError:
        # fontTools is only needed here; avoid forcing a global install
        if not shutil.which("uv"):
            sys.exit("fontTools missing: pip3 install --user fonttools  (or install uv)")
        print("fontTools missing, re-running under 'uv run --with fonttools'")
        return subprocess.call(["uv", "run", "--quiet", "--with", "fonttools",
                                "--python", "3.12", "python", __file__] + sys.argv[1:])

    ap = argparse.ArgumentParser()
    ap.add_argument("--family", default="montserrat")
    ap.add_argument("--weight", type=int, default=800)
    ap.add_argument("--name", default="MSBlack", help="unique family name for the static face")
    ap.add_argument("--dir", default="~/.local/share/mx-tiktok-fonts")
    a = ap.parse_args()

    outdir = os.path.expanduser(a.dir)
    os.makedirs(outdir, exist_ok=True)
    dst = os.path.join(outdir, f"{a.name}.ttf")
    var = os.path.join(outdir, f".{a.family}-var.ttf")

    if not os.path.exists(var):
        url = GOOGLE.format(family=a.family.lower(), Family=a.family.capitalize())
        print(f"downloading {url}")
        try:
            urllib.request.urlretrieve(url, var)
        except Exception as e:
            sys.exit(f"download failed: {e}")

    from fontTools.ttLib import TTFont
    from fontTools.varLib.instancer import instantiateVariableFont

    f = TTFont(var)
    inst = instantiateVariableFont(f, {"wght": a.weight}, updateFontNames=False)
    for nid, val in ((1, a.name), (2, "Regular"), (4, f"{a.name} Regular"),
                     (6, f"{a.name}-Regular"), (16, a.name), (17, "Regular")):
        inst["name"].setName(val, nid, 3, 1, 0x409)
        inst["name"].setName(val, nid, 1, 0, 0)
    inst["OS/2"].usWeightClass = a.weight
    inst.save(dst)

    cmap = TTFont(dst).getBestCmap()
    missing = [c for c in REQUIRED if ord(c) not in cmap]
    print(f"saved {dst} (wght={a.weight}, family={a.name}, cmap={len(cmap)})")
    if missing:
        print(f"[FAIL] missing glyphs: {''.join(missing)}")
        return 1
    print(f"[PASS] latin accents covered: {REQUIRED}")
    print(f"\nuse: --font {a.name} --fontsdir {outdir}")
    if os.path.exists(var):
        os.remove(var)
    return 0


if __name__ == "__main__":
    sys.exit(main())
