#!/usr/bin/env python3
"""Fetch CC0 background-music candidates from Freesound as audio-only files.

Usage:
    python3 fetch_bgm.py --out DIR [--queries "upbeat pop,tropical groove"] \
        [--min-dur 12] [--max-dur 45] [--limit 8]

Reads the API key from ~/.freesound_key (never from argv, never printed).
Downloads `preview-hq-mp3` only, which keeps the license surface small: the
search is hard-filtered to Creative Commons 0, so commercial use needs no
attribution. Output stays audio-only — do not render preview videos, the user
auditions the files directly.
"""
import argparse
import json
import os
import re
import sys
import urllib.parse
import urllib.request

API = "https://freesound.org/apiv2/search/text/"
FIELDS = "id,name,duration,license,username,tags,previews,avg_rating,num_ratings"
DEFAULT_QUERIES = ["upbeat background music", "tropical pop instrumental",
                   "latin percussion groove", "happy acoustic guitar loop",
                   "corporate pop upbeat", "energetic drums loop"]


def key():
    p = os.path.expanduser("~/.freesound_key")
    if not os.path.exists(p):
        sys.exit(f"missing {p} — save the API key there with chmod 600")
    return open(p).read().strip()


def search(query, token, min_dur, max_dur, page_size=15):
    params = {
        "query": query,
        "filter": f'license:"Creative Commons 0" duration:[{min_dur} TO {max_dur}]',
        "fields": FIELDS,
        "page_size": page_size,
        "sort": "rating_desc",
        "token": token,
    }
    url = API + "?" + urllib.parse.urlencode(params)
    with urllib.request.urlopen(url, timeout=30) as r:
        return json.load(r)


def slug(name, limit=44):
    s = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    return s[:limit].rstrip("-")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--queries", default="")
    ap.add_argument("--min-dur", type=float, default=12)
    ap.add_argument("--max-dur", type=float, default=45)
    ap.add_argument("--limit", type=int, default=8)
    a = ap.parse_args()

    token = key()
    queries = [q.strip() for q in a.queries.split(",")] if a.queries else DEFAULT_QUERIES
    found = {}
    for q in queries:
        try:
            data = search(q, token, a.min_dur, a.max_dur)
        except Exception as e:
            print(f"[{q}] ERROR {e}")
            continue
        hits = len(data.get("results", []))
        print(f"{q:<32} hits={data.get('count')} shown={hits}")
        for it in data.get("results", []):
            found.setdefault(it["id"], it)

    if not found:
        sys.exit("no candidates matched (CC0 catalog is small; try broader queries)")

    ranked = sorted(found.values(),
                    key=lambda i: i.get("avg_rating", 0) * min(i.get("num_ratings", 0), 20) ** 0.5,
                    reverse=True)[: a.limit]
    os.makedirs(a.out, exist_ok=True)
    print(f"\n{'idx':>3} {'id':>8} {'dur':>6} {'rating':>12}  name")
    for i, it in enumerate(ranked, 1):
        url = it["previews"].get("preview-hq-mp3") or it["previews"].get("preview-lq-mp3")
        dst = os.path.join(a.out, f"{i:02d}_{slug(it['name'])}.mp3")
        if not os.path.exists(dst):
            urllib.request.urlretrieve(url, dst)
        print(f"{i:>3} {it['id']:>8} {it['duration']:5.1f}s "
              f"★{it.get('avg_rating', 0):.1f}({it.get('num_ratings', 0)})  {os.path.basename(dst)}")

    json.dump([{"id": i["id"], "name": i["name"], "duration": i["duration"]} for i in ranked],
              open(os.path.join(a.out, "index.json"), "w"), indent=1)
    print(f"\n{len(ranked)} audio files -> {a.out}")


if __name__ == "__main__":
    main()
