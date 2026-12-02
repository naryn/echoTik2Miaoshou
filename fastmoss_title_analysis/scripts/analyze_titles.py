#!/usr/bin/env python3
"""客观特征计算（不依赖 LLM，完全可复现）。

输入 processed/products.csv，输出 processed/title_features.jsonl。

计算：
- 字符数 / 单词数
- 语言判定（西班牙语 / 英语 / 混合）
- 结构标记：Buen Fin 前缀、#TOP PICKS、#数字、方括号前缀、竖线分隔、结尾句号
- 核心词是否前置（首 token 是否为商品核心词，用词性/关键词表近似）
- 关键词重复率（去停用词后重复 token 占比）
- 长度分桶
"""

from __future__ import annotations

import csv
import json
import os
import re

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PRODUCTS_CSV = os.path.join(BASE_DIR, "processed", "products.csv")
OUT = os.path.join(BASE_DIR, "processed", "title_features.jsonl")

# 西语/英语特征字符与停用词（用于语言判定）
ES_CHARS = "áéíóúñü¿¡"
ES_STOPWORDS = {
    "de", "la", "el", "los", "las", "del", "para", "con", "y", "en", "una", "un",
    "por", "es", "al", "se", "su", "o", "más", "sin", "como", "que", "no", "lo",
    "del", "pieza", "piezas", "decoración", "decoraciones", "navidad", "navideño",
    "navideña", "navideñas", "hogar", "árbol", "adorno", "adornos", "set", "juego",
    "regalo", "regalos", "color", "colores", "diseño", "diseños",
}
EN_STOPWORDS = {
    "the", "for", "and", "with", "home", "decor", "decoration", "decorations",
    "christmas", "tree", "holiday", "party", "gift", "gifts", "perfect", "ideal",
    "set", "piece", "pieces", "pcs", "ornament", "ornaments", "suitable", "use",
    "of", "to", "a", "an", "in", "on", "your",
}

# 商品核心词（词表近似，用于判断是否前置）
CORE_NOUNS = {
    "adorno", "adornos", "bolas", "navideñas", "navideños", "cortina", "cortinas",
    "funda", "porta", "soporte", "bandeja", "falda", "camino", "mantel", "cartera",
    "corona", "guirnalda", "luces", "pantuflas", "caja", "bolsas", "pegatinas",
    "imanes", "figuras", "kit", "set", "pcs", "pieces", "ornament", "ornaments",
    "curtain", "skirt", "wreath", "garland", "lights", "cover", "holder", "bag",
    "bags", "sticker", "stickers", "magnet", "magnets", "statue", "doll", "vase",
    "tray", "candle", "ball", "balls", "decoration", "decorations", "banner",
    "gloves", "calendar", "sponge", "brush", "hooks", "towel", "envelope",
}

MARKETING_TOKENS = {
    "perfect", "perfecto", "perfecta", "ideal", "ideales", "oferta", "premium",
    "best", "top", "luxury", "deluxe", "premium", "última", "flash", "limitado",
}


def detect_language(title: str) -> str:
    """粗略判定标题语言：ES / EN / MIXED。"""
    lower = title.lower()
    es_char = sum(1 for c in title if c in ES_CHARS or c in "ñÑ")
    # 西语重音字符越多越倾向西语；否则看停用词命中
    words = re.findall(r"[a-záéíóúñü]+", lower)
    if not words:
        return "OTHER"
    es_hits = sum(1 for w in words if w in ES_STOPWORDS)
    en_hits = sum(1 for w in words if w in EN_STOPWORDS)
    if es_char >= 2 or es_hits > en_hits * 2:
        return "ES"
    if en_hits > es_hits * 2 and es_char == 0:
        return "EN"
    if es_hits > 0 and en_hits > 0:
        return "MIXED"
    if es_char > 0:
        return "ES"
    if en_hits > 0:
        return "EN"
    return "OTHER"


def tokenize(title: str) -> list[str]:
    return re.findall(r"[a-záéíóúñü0-9]+", title.lower())


def repetition_rate(title: str) -> float:
    tokens = tokenize(title)
    if not tokens:
        return 0.0
    content = [t for t in tokens if t not in ES_STOPWORDS and t not in EN_STOPWORDS and len(t) > 2]
    if not content:
        return 0.0
    counts: dict[str, int] = {}
    for t in content:
        counts[t] = counts.get(t, 0) + 1
    repeated = sum(1 for c in counts.values() if c > 1)
    return round(repeated / len(content), 4)


def core_keyword_front(title: str) -> bool:
    """首 token 是否接近商品核心词（近似，基于词干）。"""
    tokens = tokenize(title)
    if not tokens:
        return False
    first = tokens[0]
    # 去掉数量前缀（12/24 等）后看第二个 token
    candidates = [tokens[0]]
    if re.match(r"^\d+$", first) or re.match(r"^\d+/\d+", first):
        if len(tokens) > 1:
            candidates.append(tokens[1])
    return any(t in CORE_NOUNS or t.rstrip("s") in CORE_NOUNS for t in candidates)


def length_bucket(n: int) -> str:
    for lo, hi, label in [
        (1, 50, "1-50"),
        (51, 75, "51-75"),
        (76, 100, "76-100"),
        (101, 125, "101-125"),
        (126, 150, "126-150"),
        (151, 175, "151-175"),
        (176, 200, "176-200"),
    ]:
        if lo <= n <= hi:
            return label
    return "200+"


def main() -> None:
    with open(PRODUCTS_CSV, encoding="utf-8-sig") as f:
        rows = list(csv.DictReader(f))

    out_rows = []
    for r in rows:
        title = r["product_title"]
        n_char = len(title)
        n_word = len(tokenize(title))
        lang = detect_language(title)
        out_rows.append(
            {
                "product_id": r["product_id"],
                "internal_id": r.get("internal_id", ""),
                "character_count": n_char,
                "word_count": n_word,
                "language": lang,
                "has_buen_fin_prefix": bool(re.match(r"^\s*[\[【]\s*Buen Fin", title, re.I)),
                "has_top_picks": "#TOP PICKS" in title.upper(),
                "has_hash_id": bool(re.search(r"#\d+", title)),
                "has_bracket_prefix": bool(re.match(r"^\s*[\[【]", title)),
                "has_pipe": "|" in title,
                "ends_with_period": title.rstrip().endswith("."),
                "core_keyword_front": core_keyword_front(title),
                "keyword_repetition_rate": repetition_rate(title),
                "length_bucket": length_bucket(n_char),
            }
        )

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as f:
        for row in out_rows:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    # 打印概要
    from collections import Counter
    lang_c = Counter(x["language"] for x in out_rows)
    bucket_c = Counter(x["length_bucket"] for x in out_rows)
    buenfin = sum(1 for x in out_rows if x["has_buen_fin_prefix"])
    toppicks = sum(1 for x in out_rows if x["has_top_picks"])
    print(f"total: {len(out_rows)}")
    print(f"language: {dict(lang_c)}")
    def _bk(k):
        return 999 if k == "200+" else int(k.split("-")[0])
    print(f"length buckets: {dict(sorted(bucket_c.items(), key=lambda kv: _bk(kv[0])))}")
    print(f"buen_fin_prefix: {buenfin}, top_picks: {toppicks}")


if __name__ == "__main__":
    main()
