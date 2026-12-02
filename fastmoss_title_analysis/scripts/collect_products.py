#!/usr/bin/env python3
"""从服务端 SQLite 库抽取「商品列表」库的墨西哥站商品与榜单销量数据。

数据来源：
- products 表（商品主数据，即扩展「商品列表」库）
- rank_entries + rank_snapshots（榜单明细与销量/GMV/价格/达人/排名）

输出：
- raw/sales_ranking.jsonl      销量榜（daily:top-sold）明细
- raw/trending_ranking.jsonl   飙升榜（daily:news-burst）明细
- raw/gmv_ranking.jsonl        销售额榜（数据中无原生销售额榜快照，留空并记录日志）
- raw/comparison_products.jsonl 商品列表全量（223 条，含去重后的合并销量）
- raw/collection_log.jsonl     采集日志（来源、口径、限制说明）
- processed/products.csv       商品全量（UTF-8 BOM）
- processed/matched_products.csv 关联了榜单来源与排名的商品

说明：本脚本只读数据库，不做任何写入；销量口径为 FastMoss 榜单销量字段
（rank_snapshots.d_type=28，即近30天口径，部分商品仅单一采集时间点，标注为近似值）。
"""

from __future__ import annotations

import csv
import json
import os
import sqlite3
from datetime import datetime, timezone

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.path.join(BASE_DIR, "..", "server", "data", "echotik.db")
OUT_RAW = os.path.join(BASE_DIR, "raw")
OUT_PROC = os.path.join(BASE_DIR, "processed")


def _db_uri(path: str) -> str:
    return f"file:{os.path.abspath(path)}?mode=ro"


def _json_loads(raw):
    if not raw:
        return None
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return None


def _to_int(v):
    if v is None:
        return None
    try:
        return int(float(v))
    except (TypeError, ValueError):
        return None


def _to_float(v):
    if v is None:
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def split_category(cat: str | None):
    """把 '居家日用 / 节庆及派对用品 / 节日装饰' 拆为 l1/l2/l3。"""
    parts = [p.strip() for p in (cat or "").split("/") if p.strip()]
    return (
        parts[0] if len(parts) > 0 else None,
        parts[1] if len(parts) > 1 else None,
        parts[2] if len(parts) > 2 else None,
    )


def main() -> None:
    os.makedirs(OUT_RAW, exist_ok=True)
    os.makedirs(OUT_PROC, exist_ok=True)
    collected_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    conn = sqlite3.connect(_db_uri(DB_PATH), uri=True)
    conn.row_factory = sqlite3.Row
    cur = conn.cursor()

    # ---- 商品主数据 ----
    cur.execute(
        """
        SELECT id, platform, region, external_product_id, title, shop_id, shop_name,
               image_url, detail_url, first_seen_at, last_seen_at, raw_excerpt, seller_type
        FROM products
        WHERE title != ''
        ORDER BY last_seen_at DESC
        """
    )
    products = [dict(r) for r in cur.fetchall()]

    # ---- 榜单明细（含快照来源） ----
    cur.execute(
        """
        SELECT e.product_id, e.rank_position, e.sales, e.gmv, e.metrics_json,
               s.ranking_type, s.ranking_variant, s.category_name, s.date_type, s.d_type,
               s.source_platform, s.status
        FROM rank_entries e
        JOIN rank_snapshots s ON e.snapshot_id = s.snapshot_id
        """
    )
    rank_rows = [dict(r) for r in cur.fetchall()]
    conn.close()

    # 按商品聚合榜单信息：榜单类型集合、最优排名、销量/GMV/价格/达人取最大值
    rank_by_product: dict[str, list[dict]] = {}
    for r in rank_rows:
        rank_by_product.setdefault(r["product_id"], []).append(r)

    def best_metric(p_rows, key, cast):
        vals = [cast(p.get(key)) for p in p_rows]
        vals = [v for v in vals if v is not None]
        return max(vals) if vals else None

    def metrics_value(p_rows, key, cast):
        vals = []
        for p in p_rows:
            m = _json_loads(p.get("metrics_json"))
            if isinstance(m, dict) and key in m:
                v = cast(m[key])
                if v is not None:
                    vals.append(v)
        return max(vals) if vals else None

    # ---- 生成榜单 raw 文件 ----
    sales_ranking, trending_ranking = [], []
    for r in rank_rows:
        m = _json_loads(r.get("metrics_json")) or {}
        cat = m.get("all_category_name") or ([r.get("category_name")] if r.get("category_name") else [])
        rec = {
            "product_id": r["product_id"],
            "ranking_type": r["ranking_type"],
            "ranking_variant": r["ranking_variant"],
            "ranking_position": r["rank_position"],
            "sales": r["sales"],
            "gmv": r["gmv"],
            "price_mxn": m.get("price"),
            "author_count": m.get("author_count"),
            "total_author_count": m.get("total_author_count"),
            "launch_time": m.get("launch_time"),
            "all_category_name": cat,
            "source_platform": r["source_platform"],
            "collected_at": collected_at,
        }
        if r["ranking_type"] == "daily" and r["ranking_variant"] == "top-sold":
            sales_ranking.append(rec)
        elif r["ranking_type"] == "daily" and r["ranking_variant"] == "news-burst":
            trending_ranking.append(rec)

    # 排序并去重（同一商品保留最优排名）
    def dedupe(rows):
        best = {}
        for r in rows:
            pid = r["product_id"]
            if pid not in best or r["ranking_position"] < best[pid]["ranking_position"]:
                best[pid] = r
        return sorted(best.values(), key=lambda x: x["ranking_position"])

    sales_ranking = dedupe(sales_ranking)
    trending_ranking = dedupe(trending_ranking)

    # ---- 合并商品记录 ----
    merged = []
    for p in products:
        rid = p["id"]
        p_rows = rank_by_product.get(rid, [])
        ex = _json_loads(p.get("raw_excerpt")) or {}
        cat_full = ex.get("category") or None
        if not cat_full:
            # 从榜单 metrics 回退
            for pr in p_rows:
                m = _json_loads(pr.get("metrics_json")) or {}
                names = m.get("all_category_name")
                if names:
                    cat_full = " / ".join(names)
                    break
        l1, l2, l3 = split_category(cat_full)
        ranking_types = sorted({f"{r['ranking_type']}:{r['ranking_variant']}" for r in p_rows})
        best_pos = min((r["rank_position"] for r in p_rows), default=None)

        # 销量/GMV：优先 raw_excerpt（商品详情口径），回退榜单最大值
        sales = _to_int(ex.get("sales_raw"))
        gmv = _to_float(ex.get("gmv_raw"))
        if sales is None:
            sales = best_metric(p_rows, "sales", _to_int)
        if gmv is None:
            gmv = best_metric(p_rows, "gmv", _to_float)

        rec = {
            "product_id": p["external_product_id"] or rid,
            "internal_id": rid,
            "product_title": p["title"],
            "product_url": p["detail_url"],
            "image_url": p["image_url"],
            "category": cat_full,
            "category_l1": l1,
            "category_l2": l2,
            "category_l3": l3,
            "shop_name": p["shop_name"],
            "shop_id": p["shop_id"],
            "shop_type": "跨境店" if p["seller_type"] == 3 else (str(p["seller_type"]) if p["seller_type"] else None),
            "seller_type": p["seller_type"],
            "price_mxn": metrics_value(p_rows, "price", _to_float),
            "sales_7d": None,
            "sales_30d": sales,
            "gmv_30d": gmv,
            "total_sales": None,
            "creator_count": metrics_value(p_rows, "author_count", _to_int),
            "video_count": None,
            "rating": None,
            "review_count": None,
            "listing_date": ex.get("launch_time") or metrics_value(p_rows, "launch_time", lambda v: v),
            "ranking_type": ";".join(ranking_types) if ranking_types else None,
            "ranking_position": best_pos,
            "collected_at": collected_at,
            "source_url": "https://www.fastmoss.com/",
        }
        merged.append(rec)

    # ---- 写 raw 文件 ----
    def write_jsonl(path, rows):
        with open(path, "w", encoding="utf-8") as f:
            for r in rows:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")

    write_jsonl(os.path.join(OUT_RAW, "sales_ranking.jsonl"), sales_ranking)
    write_jsonl(os.path.join(OUT_RAW, "trending_ranking.jsonl"), trending_ranking)
    write_jsonl(os.path.join(OUT_RAW, "gmv_ranking.jsonl"), [])  # 无原生销售额榜快照
    write_jsonl(os.path.join(OUT_RAW, "comparison_products.jsonl"), merged)

    log = [
        {
            "event": "collect_start",
            "collected_at": collected_at,
            "source": "server/data/echotik.db (products + rank_entries + rank_snapshots)",
            "region": "MX",
        },
        {
            "event": "data_summary",
            "products_total": len(products),
            "rank_entries_total": len(rank_rows),
            "sales_ranking_count": len(sales_ranking),
            "trending_ranking_count": len(trending_ranking),
            "gmv_ranking_count": 0,
            "note_gmv_ranking": "数据中无原生「销售额榜」快照（ranking_type 仅 daily:top-sold / daily:news-burst / products），GMV 以商品级 gmv 字段呈现",
        },
        {
            "event": "limitations",
            "all_cross_border": "全部 223 条商品 seller_type=3（跨境店），无本土店样本，无法做本土店 vs 跨境店对比",
            "category_bias": "类目高度集中于「居家日用/节庆及派对用品」（圣诞装饰），其他类目样本极少",
            "sales_period": "销量口径为 FastMoss 榜单销量字段（rank_snapshots.d_type=28，近30天口径），单一采集时间点，非严格 7/30 天分桶",
            "missing_fields": "rating / review_count / video_count / total_sales 等字段原始数据未采集，置 null",
        },
        {"event": "collect_end", "collected_at": collected_at},
    ]
    write_jsonl(os.path.join(OUT_RAW, "collection_log.jsonl"), log)

    # ---- 写 CSV（UTF-8 BOM） ----
    csv_fields = [
        "internal_id", "product_id", "product_title", "product_url", "category", "category_l1",
        "category_l2", "category_l3", "shop_name", "shop_type", "price_mxn",
        "sales_7d", "sales_30d", "gmv_30d", "total_sales", "creator_count",
        "video_count", "rating", "review_count", "listing_date", "ranking_type",
        "ranking_position", "collected_at", "source_url",
    ]

    def write_csv(path, rows, fields):
        with open(path, "w", encoding="utf-8-sig", newline="") as f:
            w = csv.DictWriter(f, fieldnames=fields, extrasaction="ignore")
            w.writeheader()
            for r in rows:
                w.writerow({k: ("" if r.get(k) is None else r.get(k)) for k in fields})

    write_csv(os.path.join(OUT_PROC, "products.csv"), merged, csv_fields)
    # matched：仅保留有榜单来源的商品
    matched = [r for r in merged if r["ranking_type"]]
    write_csv(os.path.join(OUT_PROC, "matched_products.csv"), matched, csv_fields)

    print(f"products total: {len(products)}")
    print(f"rank_entries total: {len(rank_rows)}")
    print(f"sales_ranking: {len(sales_ranking)}, trending_ranking: {len(trending_ranking)}")
    print(f"merged: {len(merged)}, matched: {len(matched)}")
    print("wrote raw/*.jsonl and processed/*.csv")


if __name__ == "__main__":
    main()
