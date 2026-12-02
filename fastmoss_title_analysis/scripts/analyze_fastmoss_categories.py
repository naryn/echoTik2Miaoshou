#!/usr/bin/env python3
"""任务二：FastMoss 其他类目周榜标题风格分析。

流程（可复现，不依赖 LLM 主观经验）：
1. 读 raw/fastmoss_categories.jsonl（500 条，5 类目 × Top100 周榜）
2. 解析销量/GMV（"30.2k"→30200、"MX$4.2m"→4200000）
3. 输出 processed/fastmoss_categories.csv（UTF-8 BOM）
4. 计算客观特征 → processed/fastmoss_categories_features.jsonl
5. 规则式 6 风格分类（透明启发式）→ processed/fastmoss_categories_style.jsonl
6. 打印统计（风格分布/按类目/销量关联）

6 风格：普通直译 / 电商本地化 / SEO关键词优化 / 关键词堆砌 / 简洁自然 / 营销表达
"""
from __future__ import annotations

import csv
import json
import os
import re
import statistics
from collections import Counter, defaultdict

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(BASE_DIR, "raw", "fastmoss_categories.jsonl")
PROC = os.path.join(BASE_DIR, "processed")
REP = os.path.join(BASE_DIR, "reports")

CAT_CN = {
    "Womenswear & Underwear": "女装",
    "Shoes": "鞋靴",
    "Kitchenware": "厨房",
    "Pet Supplies": "宠物",
    "Toys & Hobbies": "玩具",
}

STYLE_CN = {
    "literal_translation": "普通直译",
    "ecommerce_localization": "电商本地化",
    "seo_optimization": "SEO关键词优化",
    "keyword_stuffing": "关键词堆砌",
    "natural_expression": "简洁自然",
    "marketing_expression": "营销表达",
}
STYLE_KEYS = list(STYLE_CN.keys())


# ---------- 数值解析 ----------
def parse_num(s: str) -> float | None:
    """'30.2k'→30200, '1.6m'→1600000, '898'→898.0"""
    if not s:
        return None
    s = s.strip().replace(",", "")
    m = re.match(r"^(-?\d+(?:\.\d+)?)\s*([kKmMbB]?)$", s)
    if not m:
        return None
    v = float(m.group(1))
    unit = m.group(2).lower()
    mult = {"": 1, "k": 1e3, "m": 1e6, "b": 1e9}.get(unit, 1)
    return v * mult


def parse_gmv(s: str) -> float | None:
    """'MX$4.2m'→4200000, '$263.0k'→263000, 'MX$331.8k'→331800"""
    if not s:
        return None
    return parse_num(re.sub(r"^[^\d-]+", "", s.strip()))


# ---------- 语言与特征 ----------
ES_CHARS = "áéíóúñü¿¡"
ES_STOP = {
    "de", "la", "el", "los", "las", "del", "para", "con", "y", "en", "una", "un",
    "por", "es", "al", "se", "su", "o", "mas", "más", "sin", "como", "que", "no",
    "lo", "para", "mujer", "hombre", "color", "colores", "diseño", "diseños",
    "set", "juego", "kit", "pieza", "piezas", "pcs", "talla", "tallas",
}
EN_STOP = {
    "the", "for", "and", "with", "of", "to", "a", "an", "in", "on", "your", "set",
    "pcs", "piece", "pieces", "suitable", "use", "new", "women", "men", "for",
}
LOCAL_TERMS = {
    "sudadera", "botas", "pantuflas", "zapatos", "zapatillas", "playera",
    "calcetines", "medias", "ropa", "camiseta", "falda", "vestido", "navidad",
    "navideño", "navideña", "navideñas", "navideños", "mascota", "perro", "gato",
    "cocina", "cocina", "hogar", "casa", "bebe", "bebé", "niño", "niña",
    "mujer", "hombre", "talla", "tallas", "regalo", "regalos", "descuento",
    "oferta", "envio", "envío", "gratis", "calidad", "cómodo", "cómoda",
}
MARKETING_WORDS = {
    "buen", "fin", "new", "premium", "best", "top", "offer", "oferta", "flash",
    "limitado", "limited", "exclusive", "exclusivo", "promo", "sale", "rebaja",
    "descuento", "hot", "trending", "popular", "nuevo", "nueva", "última", "ultima",
}
TRANSLATION_ARTIFACTS = {
    "para mujer", "para hombre", "para el hogar", "adecuado para", "adecuadas para",
    "ideal para", "perfecto para", "disponible en", "viene con", "hecho de",
    "de alta calidad", "fácil de usar", "fácil de limpiar",
}


def detect_language(title: str) -> str:
    lower = title.lower()
    words = re.findall(r"[a-záéíóúñü]+", lower)
    if not words:
        return "OTHER"
    es_char = sum(1 for c in title if c in ES_CHARS)
    es_hits = sum(1 for w in words if w in ES_STOP)
    en_hits = sum(1 for w in words if w in EN_STOP)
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
    content = [t for t in tokens if t not in ES_STOP and t not in EN_STOP and len(t) > 2]
    if not content:
        return 0.0
    counts: dict[str, int] = {}
    for t in content:
        counts[t] = counts.get(t, 0) + 1
    repeated = sum(1 for c in counts.values() if c > 1)
    return round(repeated / len(content), 4)


def length_bucket(n: int) -> str:
    for lo, hi, label in [
        (1, 60, "1-60"), (61, 90, "61-90"), (91, 120, "91-120"),
        (121, 150, "121-150"), (151, 180, "151-180"), (181, 220, "181-220"),
    ]:
        if lo <= n <= hi:
            return label
    return "220+"


def compute_features(title: str) -> dict:
    lower = title.lower()
    words = tokenize(title)
    num_commas = title.count(",")
    num_pipes = title.count("|")
    has_marketing = any(w in lower for w in MARKETING_WORDS) or bool(re.search(r"\[|\]|#", title))
    has_bracket = bool(re.match(r"^\s*[\[【]", title))
    has_local = any(t in lower for t in LOCAL_TERMS)
    has_artifact = any(t in lower for t in TRANSLATION_ARTIFACTS)
    return {
        "character_count": len(title),
        "word_count": len(words),
        "num_commas": num_commas,
        "num_pipes": num_pipes,
        "language": detect_language(title),
        "repetition_rate": repetition_rate(title),
        "has_marketing_word": has_marketing,
        "has_bracket_prefix": has_bracket,
        "has_local_terms": has_local,
        "has_translation_artifact": has_artifact,
        "length_bucket": length_bucket(len(title)),
    }


# ---------- 规则式 6 风格分类 ----------
def classify_style(ft: dict) -> tuple[str, list[str], dict[str, int], float]:
    """返回 (主风格, 次风格列表, 各风格得分, 置信度)。

    透明启发式（基于客观特征），优先级从高到低：
    - 营销表达：营销词/Buen Fin/[NEW]/方括号/#
    - 关键词堆砌：重复率高 或 (长标题 + 多逗号短语 + 重复)
    - SEO优化：逗号分隔短语 >= 3 个（关键词罗列）
    - 简洁自然：短 + 少逗号 + 无营销词 + 无翻译痕迹
    - 电商本地化：西语 + 本地词
    - 普通直译：翻译痕迹（"para mujer"/"ideal para"/"adecuado para"等）
    """
    scores = {k: 0 for k in STYLE_KEYS}
    n_char = ft["character_count"]
    n_comma = ft["num_commas"]
    rep = ft["repetition_rate"]
    lang = ft["language"]

    # 营销表达
    if ft["has_marketing_word"]:
        scores["marketing_expression"] += 70
        if ft["has_bracket_prefix"]:
            scores["marketing_expression"] += 20
    # 关键词堆砌
    if rep >= 0.15:
        scores["keyword_stuffing"] += 55 + int(min(rep, 0.5) * 100)
    if n_char > 160 and n_comma >= 4 and rep >= 0.10:
        scores["keyword_stuffing"] += 30
    # SEO 优化（多短语罗列）
    if n_comma >= 3:
        scores["seo_optimization"] += 50 + min(n_comma, 8) * 4
    if n_comma >= 1 and 80 <= n_char <= 200:
        scores["seo_optimization"] += 15
    # 简洁自然
    if n_char <= 80 and n_comma <= 1 and not ft["has_marketing_word"] and not ft["has_translation_artifact"]:
        scores["natural_expression"] += 75
    elif n_char <= 100 and n_comma <= 2:
        scores["natural_expression"] += 35
    # 电商本地化
    if lang == "ES" and ft["has_local_terms"]:
        scores["ecommerce_localization"] += 70
    elif lang == "ES":
        scores["ecommerce_localization"] += 45
    elif ft["has_local_terms"]:
        scores["ecommerce_localization"] += 40
    # 普通直译
    if ft["has_translation_artifact"]:
        scores["literal_translation"] += 65
    if lang == "MIXED" and not ft["has_marketing_word"]:
        scores["literal_translation"] += 30

    # 主/次风格：按得分排序
    ranked = sorted(scores.items(), key=lambda kv: kv[1], reverse=True)
    primary = ranked[0][0] if ranked[0][1] > 0 else "natural_expression"
    secondary = [k for k, v in ranked[1:3] if v >= 40]
    # 置信度：主风格得分相对第二名的领先幅度
    top, second = ranked[0][1], (ranked[1][1] if len(ranked) > 1 else 0)
    gap = top - second
    conf = 0.6 + min(gap / 100, 0.35) if top > 0 else 0.5
    return primary, secondary, scores, round(conf, 2)


# ---------- 主流程 ----------
def main() -> None:
    os.makedirs(PROC, exist_ok=True)
    os.makedirs(REP, exist_ok=True)

    raw = [json.loads(l) for l in open(RAW, encoding="utf-8")]

    # 去重（按 productId，保留首个出现）
    seen: set[str] = set()
    items = []
    for r in raw:
        if r["productId"] in seen:
            continue
        seen.add(r["productId"])
        items.append(r)

    # 构建 CSV + 特征 + 风格
    csv_rows = []
    feats = []
    styles = []
    for r in items:
        title = r["title"].strip()
        ft = compute_features(title)
        primary, secondary, scores, conf = classify_style(ft)
        sales = parse_num(r.get("unitsSold", ""))
        gmv = parse_gmv(r.get("gmv", ""))
        total_units = parse_num(r.get("totalUnits", ""))
        internal_id = "fm_" + r["productId"]
        csv_rows.append({
            "internal_id": internal_id,
            "product_id": r["productId"],
            "product_title": title,
            "category_l1_id": r["category_l1_id"],
            "category_l1_name": r["category_l1_name"],
            "category_l1_cn": CAT_CN.get(r["category_l1_name"], r["category_l1_name"]),
            "category_l3": r.get("category", ""),
            "shop_name": r.get("shop", ""),
            "units_sold_7d": r.get("unitsSold", ""),
            "units_sold_7d_num": sales if sales is not None else "",
            "growth_rate": r.get("growthRate", ""),
            "gmv": r.get("gmv", ""),
            "gmv_num": gmv if gmv is not None else "",
            "total_units": r.get("totalUnits", ""),
            "rank": r.get("rank", ""),
            "page": r.get("page", ""),
            "collected_at": r.get("collected_at", ""),
        })
        feats.append({
            "product_id": r["productId"],
            "internal_id": internal_id,
            **ft,
        })
        styles.append({
            "id": internal_id,
            "primary_style": primary,
            "secondary_styles": secondary,
            "style_scores": scores,
            "confidence": conf,
            "analysis_reason": "",
        })

    # 写 CSV（UTF-8 BOM）
    csv_fields = list(csv_rows[0].keys())
    with open(os.path.join(PROC, "fastmoss_categories.csv"), "w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, fieldnames=csv_fields)
        w.writeheader()
        for row in csv_rows:
            w.writerow(row)

    # 写特征 + 风格 JSONL
    with open(os.path.join(PROC, "fastmoss_categories_features.jsonl"), "w", encoding="utf-8") as f:
        for x in feats:
            f.write(json.dumps(x, ensure_ascii=False) + "\n")
    with open(os.path.join(PROC, "fastmoss_categories_style.jsonl"), "w", encoding="utf-8") as f:
        for x in styles:
            f.write(json.dumps(x, ensure_ascii=False) + "\n")

    # ---------- 统计 ----------
    rows = []
    for c, f_, s in zip(csv_rows, feats, styles):
        rows.append({**c, **f_, "primary_style": s["primary_style"], "secondary_styles": s["secondary_styles"], "style_scores": s["style_scores"]})

    def med(vals):
        v = [x for x in vals if x is not None]
        return statistics.median(v) if v else None

    n = len(rows)
    print("=" * 64)
    print(f"总样本（去重后）: {n}")
    print(f"有周销量样本: {sum(1 for r in rows if r['units_sold_7d_num'] != '')}")
    print()

    # 语言分布
    print("=== 语言分布 ===")
    print("  ", dict(Counter(r["language"] for r in rows)))
    print()

    # 长度分布
    print("=== 标题长度（字符）===")
    print("  均值:", round(statistics.mean(r["character_count"] for r in rows), 1))
    print("  中位数:", med(r["character_count"] for r in rows))
    def _bk(k):
        return 999 if k == "220+" else int(k.split("-")[0])
    print("  分桶:", dict(sorted(Counter(r["length_bucket"] for r in rows).items(), key=lambda kv: _bk(kv[0]))))
    print()

    # 风格分布（全量）
    print("=== 主风格分布（全量）===")
    prim = Counter(r["primary_style"] for r in rows)
    for k, v in prim.most_common():
        print(f"  {STYLE_CN[k]}: {v} ({round(v/n*100,1)}%)")
    print()
    print("=== 多标签分布（全量，次风格>=40 计入）===")
    for k in STYLE_KEYS:
        c = sum(1 for r in rows if k in r["secondary_styles"] or r["primary_style"] == k)
        print(f"  {STYLE_CN[k]}: {c} ({round(c/n*100,1)}%)")
    print()

    # 风格 × 销量关联（全量）
    print("=== 主风格 → 周销量中位数 / GMV中位数（全量）===")
    for k, v in prim.most_common():
        ss = [r for r in rows if r["primary_style"] == k]
        print(f"  {STYLE_CN[k]}: n={len(ss)} 销量中位={med(r['units_sold_7d_num'] for r in ss)} GMV中位={med(r['gmv_num'] for r in ss)}")
    print()

    # 按类目：风格分布 + 销量中位
    print("=== 按类目：主风格分布 ===")
    for cat in CAT_CN:
        sub = [r for r in rows if r["category_l1_name"] == cat]
        if not sub:
            continue
        pc = Counter(r["primary_style"] for r in sub)
        top_style = pc.most_common(1)[0][0] if pc else None
        print(f"\n[{CAT_CN[cat]} {cat}] n={len(sub)} 销量中位={med(r['units_sold_7d_num'] for r in sub)}")
        for k, v in pc.most_common():
            ss = [r for r in sub if r["primary_style"] == k]
            print(f"    {STYLE_CN[k]}: {v} ({round(v/len(sub)*100,1)}%) 销量中位={med(r['units_sold_7d_num'] for r in ss)}")

    # 语言 × 销量
    print("\n=== 语言 → 周销量中位数 ===")
    for lang in ["ES", "EN", "MIXED", "OTHER"]:
        sub = [r for r in rows if r["language"] == lang]
        if sub:
            print(f"  {lang}: n={len(sub)} 销量中位={med(r['units_sold_7d_num'] for r in sub)}")

    # 营销词命中率
    print("\n=== 营销词命中率 ===")
    print("  有营销词:", sum(1 for r in rows if r["has_marketing_word"]), f"({round(sum(1 for r in rows if r['has_marketing_word'])/n*100,1)}%)")
    print("  方括号前缀:", sum(1 for r in rows if r["has_bracket_prefix"]))
    print("  本地词命中:", sum(1 for r in rows if r["has_local_terms"]))
    print("  翻译痕迹:", sum(1 for r in rows if r["has_translation_artifact"]))


if __name__ == "__main__":
    main()
