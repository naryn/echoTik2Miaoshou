#!/usr/bin/env python3
"""合并数据并生成统计结果与报告数据文件。

输入：
- processed/products.csv（商品 + 销量/GMV/类目）
- processed/title_features.jsonl（客观特征）
- processed/title_style_analysis.jsonl（LLM 风格分类）

输出：
- processed/title_style_analysis.csv（合并全量，UTF-8 BOM）
- reports/STYLE_COMPARISON.csv（风格 × 分组统计）
- reports/KEYWORD_ANALYSIS.csv（关键词/本地词/翻译痕迹/营销词频）
- 打印汇总（供人工撰写报告）

统计口径：
- 销量用 sales_30d（FastMoss 榜单销量字段，近30天口径），缺失置 NaN
- 分组按 sales_30d 降序：TOP10/TOP50/TOP100/TOP200、普通动销(101-200)、低销量(末25%)
- 「混合型」= 至少 2 个维度评分 >= 60
"""

from __future__ import annotations

import csv
import json
import os
import statistics
from collections import Counter, defaultdict

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PROC = os.path.join(BASE_DIR, "processed")
REP = os.path.join(BASE_DIR, "reports")

STYLE_CN = {
    "literal_translation": "普通直译",
    "ecommerce_localization": "电商本地化",
    "seo_optimization": "SEO关键词优化",
    "keyword_stuffing": "关键词堆砌",
    "natural_expression": "简洁自然",
    "marketing_expression": "营销表达",
}
SCORE_KEYS = list(STYLE_CN.keys())
PRESENT_THRESHOLD = 60  # 维度评分 >= 60 视为该风格「出现」


def load_jsonl(path):
    return [json.loads(l) for l in open(path, encoding="utf-8")]


def median(vals):
    v = [x for x in vals if x is not None]
    return statistics.median(v) if v else None


def mean(vals):
    v = [x for x in vals if x is not None]
    return sum(v) / len(v) if v else None


def main() -> None:
    os.makedirs(REP, exist_ok=True)

    # 载入
    with open(os.path.join(PROC, "products.csv"), encoding="utf-8-sig") as f:
        products = {r["internal_id"]: r for r in csv.DictReader(f)}
    feats = {r["internal_id"]: r for r in load_jsonl(os.path.join(PROC, "title_features.jsonl"))}
    styles = {r["id"]: r for r in load_jsonl(os.path.join(PROC, "title_style_analysis.jsonl"))}

    # 合并
    rows = []
    for pid, p in products.items():
        s = styles.get(pid, {})
        ft = feats.get(pid, {})
        sales = p.get("sales_30d")
        gmv = p.get("gmv_30d")
        try:
            sales_f = float(sales) if sales not in (None, "") else None
        except ValueError:
            sales_f = None
        try:
            gmv_f = float(gmv) if gmv not in (None, "") else None
        except ValueError:
            gmv_f = None
        scores = s.get("style_scores", {})
        present = [k for k in SCORE_KEYS if (scores.get(k) or 0) >= PRESENT_THRESHOLD]
        hybrid = len(present) >= 2
        rows.append({
            "internal_id": pid,
            "product_id": p.get("product_id", ""),
            "product_title": p.get("product_title", ""),
            "product_url": p.get("product_url", ""),
            "category": p.get("category", ""),
            "category_l3": p.get("category_l3", ""),
            "shop_name": p.get("shop_name", ""),
            "shop_type": p.get("shop_type", ""),
            "price_mxn": p.get("price_mxn", ""),
            "sales_30d": sales_f,
            "gmv_30d": gmv_f,
            "listing_date": p.get("listing_date", ""),
            "ranking_type": p.get("ranking_type", ""),
            "ranking_position": p.get("ranking_position", ""),
            "language": ft.get("language", ""),
            "character_count": ft.get("character_count", ""),
            "word_count": ft.get("word_count", ""),
            "keyword_repetition_rate": ft.get("keyword_repetition_rate", ""),
            "core_keyword_front": ft.get("core_keyword_front", ""),
            "has_buen_fin_prefix": ft.get("has_buen_fin_prefix", ""),
            "primary_style": s.get("primary_style", ""),
            "secondary_styles": ";".join(s.get("secondary_styles", [])),
            "hybrid": hybrid,
            "confidence": s.get("confidence", ""),
            "analysis_reason": s.get("analysis_reason", ""),
            **{f"score_{k}": scores.get(k) for k in SCORE_KEYS},
            "present_styles": ";".join(present),
        })

    # 写合并 CSV（UTF-8 BOM）
    csv_fields = [
        "internal_id", "product_id", "product_title", "product_url", "category",
        "category_l3", "shop_name", "shop_type", "price_mxn", "sales_30d", "gmv_30d",
        "listing_date", "ranking_type", "ranking_position", "language",
        "character_count", "word_count", "keyword_repetition_rate",
        "core_keyword_front", "has_buen_fin_prefix", "primary_style",
        "secondary_styles", "hybrid", "confidence", "analysis_reason",
    ] + [f"score_{k}" for k in SCORE_KEYS] + ["present_styles"]
    with open(os.path.join(PROC, "title_style_analysis.csv"), "w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, fieldnames=csv_fields, extrasaction="ignore")
        w.writeheader()
        for r in rows:
            w.writerow({k: ("" if r.get(k) is None else r.get(k)) for k in csv_fields})

    # 排序并按销量分组
    ranked = sorted(rows, key=lambda r: (r["sales_30d"] is None, -(r["sales_30d"] or 0)))
    n = len(ranked)
    def group_of(idx):
        if idx < 10:
            return "TOP10"
        if idx < 50:
            return "TOP50"
        if idx < 100:
            return "TOP100"
        if idx < 200:
            return "TOP200"
        return "低销量组(末23条)"
    for i, r in enumerate(ranked):
        r["group"] = group_of(i)

    groups = ["TOP10", "TOP50", "TOP100", "TOP200", "低销量组(末23条)"]

    def style_stats(subset):
        out = {}
        n_sub = len(subset)
        out["样本数"] = n_sub
        out["销量中位数"] = median([r["sales_30d"] for r in subset])
        out["销量均值"] = round(mean([r["sales_30d"] for r in subset]) or 0, 1)
        out["GMV中位数"] = round(median([r["gmv_30d"] for r in subset]) or 0, 1)
        # 主风格占比
        prim = Counter(r["primary_style"] for r in subset)
        for k in STYLE_CN:
            out[f"主风格_{STYLE_CN[k]}_占比"] = round(prim.get(k, 0) / n_sub * 100, 1) if n_sub else 0
        # 多标签占比
        for k in STYLE_CN:
            cnt = sum(1 for r in subset if k in (r.get("present_styles") or "").split(";"))
            out[f"多标签_{STYLE_CN[k]}_占比"] = round(cnt / n_sub * 100, 1) if n_sub else 0
        out["混合型占比"] = round(sum(1 for r in subset if r["hybrid"]) / n_sub * 100, 1) if n_sub else 0
        out["字符数均值"] = round(mean([r["character_count"] for r in subset]) or 0, 1)
        out["词数均值"] = round(mean([r["word_count"] for r in subset]) or 0, 1)
        return out

    # STYLE_COMPARISON.csv：分组 × 主风格 × 销量
    with open(os.path.join(REP, "STYLE_COMPARISON.csv"), "w", encoding="utf-8-sig", newline="") as f:
        fieldnames = ["分组", "主风格", "样本数", "销量中位数", "销量均值", "GMV中位数"]
        w = csv.DictWriter(f, fieldnames=fieldnames)
        w.writeheader()
        for g in groups:
            sub = [r for r in ranked if r["group"] == g]
            prim = Counter(r["primary_style"] for r in sub)
            for style, cnt in prim.most_common():
                ss = [r for r in sub if r["primary_style"] == style]
                w.writerow({
                    "分组": g, "主风格": STYLE_CN.get(style, style), "样本数": cnt,
                    "销量中位数": median([r["sales_30d"] for r in ss]),
                    "销量均值": round(mean([r["sales_30d"] for r in ss]) or 0, 1),
                    "GMV中位数": round(median([r["gmv_30d"] for r in ss]) or 0, 1),
                })

    # 全量按主风格统计
    with open(os.path.join(REP, "STYLE_COMPARISON.csv"), "a", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, fieldnames=fieldnames)
        w.writerow({})
        w.writerow({"分组": "全量(223)", "主风格": "", "样本数": n,
                    "销量中位数": median([r["sales_30d"] for r in ranked]),
                    "销量均值": round(mean([r["sales_30d"] for r in ranked]) or 0, 1),
                    "GMV中位数": round(median([r["gmv_30d"] for r in ranked]) or 0, 1)})
        prim = Counter(r["primary_style"] for r in ranked)
        for style, cnt in prim.most_common():
            ss = [r for r in ranked if r["primary_style"] == style]
            w.writerow({
                "分组": "全量(223)", "主风格": STYLE_CN.get(style, style), "样本数": cnt,
                "销量中位数": median([r["sales_30d"] for r in ss]),
                "销量均值": round(mean([r["sales_30d"] for r in ss]) or 0, 1),
                "GMV中位数": round(median([r["gmv_30d"] for r in ss]) or 0, 1),
            })

    # 打印汇总
    print("=" * 60)
    print("总样本:", n)
    print("有销量样本:", sum(1 for r in ranked if r["sales_30d"] is not None))
    print("全量销量中位数:", median([r["sales_30d"] for r in ranked]))
    print("全量销量均值:", round(mean([r["sales_30d"] for r in ranked]) or 0, 1))
    print("全量 GMV 中位数:", round(median([r["gmv_30d"] for r in ranked]) or 0, 1))
    print()
    print("=== 主风格分布（全量） ===")
    prim = Counter(r["primary_style"] for r in ranked)
    for k, v in prim.most_common():
        print(f"  {STYLE_CN.get(k,k)}: {v} ({round(v/n*100,1)}%)")
    print()
    print("=== 多标签分布（全量） ===")
    for k in SCORE_KEYS:
        c = sum(1 for r in ranked if k in (r.get("present_styles") or "").split(";"))
        print(f"  {STYLE_CN[k]}: {c} ({round(c/n*100,1)}%)")
    print("  混合型(>=2风格):", sum(1 for r in ranked if r["hybrid"]))
    print()
    print("=== 语言分布 ===")
    print("  ", dict(Counter(r["language"] for r in ranked)))
    print()
    for g in groups:
        st = style_stats([r for r in ranked if r["group"] == g])
        print(f"=== {g} (n={st['样本数']}) 销量中位={st['销量中位数']} ===")
        for k in STYLE_CN:
            print(f"  主{STYLE_CN[k]}: {st[f'主风格_{STYLE_CN[k]}_占比']}%  多标签: {st[f'多标签_{STYLE_CN[k]}_占比']}%")
        print(f"  混合型: {st['混合型占比']}%  字符均值: {st['字符数均值']}")

    # 主风格 × 销量明细（全量）
    print()
    print("=== 主风格 → 销量中位数（全量） ===")
    for style, _ in prim.most_common():
        ss = [r for r in ranked if r["primary_style"] == style]
        print(f"  {STYLE_CN.get(style,style)}: n={len(ss)} 销量中位={median([r['sales_30d'] for r in ss])} 均值={round(mean([r['sales_30d'] for r in ss]) or 0,1)} GMV中位={round(median([r['gmv_30d'] for r in ss]) or 0,1)}")

    # 进入 TOP50/TOP100 比例（按主风格）
    print()
    print("=== 各风格进入 TOP50/TOP100 比例 ===")
    top50 = {r["internal_id"] for r in ranked[:50]}
    top100 = {r["internal_id"] for r in ranked[:100]}
    for style, _ in prim.most_common():
        ss = [r for r in ranked if r["primary_style"] == style]
        if not ss:
            continue
        t50 = sum(1 for r in ss if r["internal_id"] in top50) / len(ss) * 100
        t100 = sum(1 for r in ss if r["internal_id"] in top100) / len(ss) * 100
        print(f"  {STYLE_CN.get(style,style)}: TOP50占比={round(t50,1)}% TOP100占比={round(t100,1)}%")


if __name__ == "__main__":
    main()
