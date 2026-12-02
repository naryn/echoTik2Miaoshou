#!/usr/bin/env python3
"""关键词分析 + 质量抽检（客观交叉验证）。

1. 生成 reports/KEYWORD_ANALYSIS.csv：核心词/翻译痕迹/本地词/营销词频
2. 质量抽检：主风格与客观特征（语言/长度/重复率）的一致性校验
"""

from __future__ import annotations

import csv
import json
import os
from collections import Counter

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PROC = os.path.join(BASE_DIR, "processed")
REP = os.path.join(BASE_DIR, "reports")


def load_jsonl(p):
    return [json.loads(l) for l in open(p, encoding="utf-8")]


def main() -> None:
    with open(os.path.join(PROC, "products.csv"), encoding="utf-8-sig") as f:
        products = {r["internal_id"]: r for r in csv.DictReader(f)}
    feats = {r["internal_id"]: r for r in load_jsonl(os.path.join(PROC, "title_features.jsonl"))}
    styles = {r["id"]: r for r in load_jsonl(os.path.join(PROC, "title_style_analysis.jsonl"))}

    # 关键词统计
    core_cnt = Counter()
    artifact_cnt = Counter()
    local_cnt = Counter()
    marketing_cnt = Counter()
    for pid, s in styles.items():
        fe = s.get("features", {})
        core = fe.get("core_product_keyword")
        if core:
            core_cnt[core.lower()] += 1
        for a in fe.get("translation_artifacts", []):
            artifact_cnt[a] += 1
        for lw in fe.get("mexican_local_words", []):
            local_cnt[lw] += 1
        for m in fe.get("marketing_keywords", []):
            marketing_cnt[m] += 1

    def write_cnt(path, counter, header):
        with open(path, "w", encoding="utf-8-sig", newline="") as f:
            w = csv.writer(f)
            w.writerow(header)
            for k, v in counter.most_common():
                w.writerow([k, v])

    write_cnt(os.path.join(REP, "KEYWORD_ANALYSIS.csv"), core_cnt, ["core_product_keyword", "count"])
    # 追加到同一个 CSV 用多个 section（用空行分隔）
    with open(os.path.join(REP, "KEYWORD_ANALYSIS.csv"), "a", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow([])
        w.writerow(["translation_artifact", "count"])
        for k, v in artifact_cnt.most_common():
            w.writerow([k, v])
        w.writerow([])
        w.writerow(["mexican_local_word", "count"])
        for k, v in local_cnt.most_common():
            w.writerow([k, v])
        w.writerow([])
        w.writerow(["marketing_keyword", "count"])
        for k, v in marketing_cnt.most_common():
            w.writerow([k, v])

    # ===== 质量抽检：主风格 vs 客观特征一致性 =====
    print("=" * 60)
    print("质量抽检：主风格与客观特征交叉验证")
    print("=" * 60)

    # 1) 电商本地化 应主要为西语
    local = [p for p, s in styles.items() if s["primary_style"] == "ecommerce_localization"]
    local_es = sum(1 for p in local if feats[p]["language"] == "ES")
    print(f"电商本地化: n={len(local)}, 西语占比={round(local_es/len(local)*100,1)}%")

    # 2) 关键词堆砌 应主要英语且较长
    stuff = [p for p, s in styles.items() if s["primary_style"] == "keyword_stuffing"]
    stuff_en = sum(1 for p in stuff if feats[p]["language"] == "EN")
    stuff_avg_len = sum(feats[p]["character_count"] for p in stuff) / len(stuff)
    print(f"关键词堆砌: n={len(stuff)}, 英语占比={round(stuff_en/len(stuff)*100,1)}%, 平均字符={round(stuff_avg_len,1)}")

    # 3) SEO 应主要英语
    seo = [p for p, s in styles.items() if s["primary_style"] == "seo_optimization"]
    seo_en = sum(1 for p in seo if feats[p]["language"] == "EN")
    print(f"SEO优化: n={len(seo)}, 英语占比={round(seo_en/len(seo)*100,1)}%")

    # 4) 普通直译 应带翻译痕迹
    lit = [p for p, s in styles.items() if s["primary_style"] == "literal_translation"]
    for p in lit:
        art = styles[p]["features"].get("translation_artifacts", [])
        print(f"  直译样本 {p}: {styles[p]['analysis_reason'][:40]}... 痕迹={art}")

    # 5) 全量：主风格 x 语言交叉表
    print()
    print("=== 主风格 × 语言 交叉表 ===")
    from collections import defaultdict
    cross = defaultdict(Counter)
    for p, s in styles.items():
        cross[s["primary_style"]][feats[p]["language"]] += 1
    for st, langc in cross.items():
        print(f"  {st}: {dict(langc)}")

    # 6) 重复率与主风格
    print()
    print("=== 主风格 × 平均关键词重复率 ===")
    rep = defaultdict(list)
    for p, s in styles.items():
        rep[s["primary_style"]].append(feats[p]["keyword_repetition_rate"])
    for st, vals in rep.items():
        print(f"  {st}: 均值={round(sum(vals)/len(vals),3)}")


if __name__ == "__main__":
    main()
