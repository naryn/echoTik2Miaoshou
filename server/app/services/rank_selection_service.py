"""榜单选品 v3：类目驱动候选生成与市场加权评分（纯逻辑 + DB 队列生成）。

流程对应设计文档第十三节：
  商机中心快照 → 按三级类目分组 → 匹配 FastMoss 二级 cid → 取四榜并按三级名称过滤
  → 组内匹配高潜力商品/热词/热销卡片 → 粗评 → （详情信号）终评 → 分档入库。

榜单表取消硬过滤：销量/商品卡/增速/TOP1/上架天数全部作为软信号参与打分。
"""

import math
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from sqlalchemy import and_, delete, or_, select
from sqlalchemy.orm import Session

from app.models import (
    CandidateProduct,
    MarketHighPotentialItem,
    MarketHotProductItem,
    MarketKeywordItem,
    Product,
    ProductSignal,
    RankEntry,
    RankSnapshot,
)
from app.services import category_service, market_service
from app.services.market_service import normalize_market_text
from app.services.selection_service import (
    CandidateSignal,
    _author_dispersion,
    _freshness,
    _growth_quality,
    is_emerging,
)

# ---------- v3 权重（13.5） ----------
WEIGHT_COMMODITY = 0.35
WEIGHT_KEYWORD = 0.25
WEIGHT_HIGH_POTENTIAL = 0.25
WEIGHT_HOT = 0.15

# 商品力内部保留 35:25:40（增速 / 分散 / 新鲜）
COMMODITY_SUB_WEIGHTS = {"growth": 0.35, "dispersion": 0.25, "freshness": 0.40}
# 搜索词内部：热度 15 / 竞争 10 → 相对 60:40
KEYWORD_SUB_WEIGHTS = {"heat": 0.6, "competition": 0.4}
# 高潜力：类目 10 / 相似 10 / 位次销量 5 → 相对 40:40:20
HIGH_POTENTIAL_SUB_WEIGHTS = {"category": 0.4, "similarity": 0.4, "position_sales": 0.2}
# 热销：上榜 6 / 排名 5 / 趋势 4
HOT_SUB_WEIGHTS = {"listed": 6.0, "rank": 5.0, "trend": 4.0}

WEIGHT_VERSION = "v3"

# ---------- 门槛 ----------
P0_SCORE_THRESHOLD = 70.0
P1_SCORE_THRESHOLD = 50.0
P2_SCORE_THRESHOLD = 30.0
# 热词前 20% 视为高强度词
KEYWORD_TOP_PERCENTILE = 80.0
# 高潜力商品标题相似度命中阈值
HIGH_POTENTIAL_MATCH_THRESHOLD = 0.6
# 热销卡片标题匹配阈值
HOT_PRODUCT_MATCH_THRESHOLD = 0.85

P0_MIN = 5
P0_MAX = 15
ACTIVE_CATEGORY_LIMIT = 15

# 榜单表要求商机中心快照足够新，超时跳过并告警
MARKET_SNAPSHOT_MAX_AGE_MINUTES = 30
# 榜单快照参与候选生成的回看窗口
RANK_SNAPSHOT_LOOKBACK_HOURS = 24

TIER_P0 = "P0"
TIER_P1 = "P1"
TIER_P2 = "P2"
TIER_MONITOR = "MONITOR"

SOURCE_RANK_V3 = "rank-v3"


@dataclass
class RankCandidate:
    """榜单候选（单商品跨榜合并后）。"""

    product: Product
    rank_position: int
    sales: float | None
    metrics: dict
    category_names: list[str]
    category_match_level: str
    source_variants: list[str]


# ==================== 通用小工具 ====================


def _as_float(value) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip().replace(",", "").rstrip("%")
    try:
        return float(text)
    except ValueError:
        return None


def _percentile_scores(values: list[float | None]) -> list[float | None]:
    """同组百分位（0-100），并列取平均名次；None 保持 None。"""
    indexed = sorted([(v, i) for i, v in enumerate(values) if v is not None])
    n = len(indexed)
    result: list[float | None] = [None] * len(values)
    if n == 0:
        return result
    if n == 1:
        result[indexed[0][1]] = 100.0
        return result
    i = 0
    while i < n:
        j = i
        while j + 1 < n and indexed[j + 1][0] == indexed[i][0]:
            j += 1
        equal_count = j - i + 1
        # 以“严格小于当前值的数量”占“不同值数量”的比例计分，保证最高值恒为 100
        score = round(100.0 * i / max(n - equal_count, 1), 2)
        for k in range(i, j + 1):
            result[indexed[k][1]] = score
        i = j + 1
    return result


def _log_percentile(value: float, values: list[float]) -> float:
    """样本不足时退化为对数归一化，避免少量词导致分数失真（4.3）。"""
    positive = [v for v in values if v is not None and v > 0]
    if not positive:
        return 0.0
    max_value = max(positive)
    if max_value <= 0:
        return 0.0
    return round(min(100.0, 100.0 * math.log1p(max(0.0, value)) / math.log1p(max_value)), 2)


def _weighted_subscore(scores: dict, weights: dict) -> float | None:
    """按可用子项权重重归一化；全部缺失返回 None。"""
    available = {k: w for k, w in weights.items() if scores.get(k) is not None}
    if not available:
        return None
    total_weight = sum(available.values())
    value = sum(scores[k] * w for k, w in available.items()) / total_weight
    return round(max(0.0, min(100.0, value)), 2)


def _title_tokens(title_norm: str) -> set[str]:
    return {token for token in (title_norm or "").split(" ") if token}


def _title_similarity(a: str, b: str) -> float:
    """标题相似度：完全相等 1，包含 0.9，其余 token Jaccard。"""
    left = normalize_market_text(a)
    right = normalize_market_text(b)
    if not left or not right:
        return 0.0
    if left == right:
        return 1.0
    if left in right or right in left:
        return 0.9
    ta, tb = _title_tokens(left), _title_tokens(right)
    if not ta or not tb:
        return 0.0
    return len(ta & tb) / len(ta | tb)


def _category_names(item) -> list[str]:
    """从类目条目取三级名称数组。"""
    return [item.level1_cate_name, item.level2_cate_name, item.level3_cate_name]


def _market_group_key(item) -> str:
    """与分组规则一致：三级归一化名，缺失时向上归到二级/一级。"""
    for name in (item.level3_cate_name, item.level2_cate_name, item.level1_cate_name):
        key = normalize_market_text(name)
        if key:
            return key[:256]
    return ""


def _match_l3(names: list[str], target_l3: str) -> str:
    """按 all_category_name[2] 匹配三级名称，返回 3 / 3_fuzzy / 空。"""
    if not target_l3 or len(names) < 3 or not names[2]:
        return ""
    left = normalize_market_text(names[2])
    right = normalize_market_text(target_l3)
    if not left or not right:
        return ""
    if left == right:
        return "3"
    if left in right or right in left:
        return "3_fuzzy"
    return ""


# ==================== 13.2 类目分组 ====================


def group_market_categories(
    high_potential: list,
    keywords: list,
    limit: int = ACTIVE_CATEGORY_LIMIT,
) -> list[dict]:
    """把高潜力商品与热词按三级类目分组，返回活跃类目（按信号强度排序）。"""
    buckets: dict[str, dict] = {}

    def add(item, kind: str) -> None:
        names = _category_names(item)
        level = 3
        key = normalize_market_text(names[2])
        if not key:
            level, key = 2, normalize_market_text(names[1])
        if not key:
            level, key = 1, normalize_market_text(names[0])
        if not key:
            return
        bucket = buckets.get(key)
        if bucket is None:
            bucket = {
                "category_key": key[:256],
                "tk_l1_name": names[0] or "",
                "tk_l2_name": names[1] or "",
                "tk_l3_name": names[2] or "",
                "category_level": level,
                "high_potential_count": 0,
                "keyword_count": 0,
                "heat_total": 0.0,
            }
            buckets[key] = bucket
        elif level > bucket["category_level"]:
            bucket["category_level"] = level
            bucket["tk_l1_name"] = names[0] or bucket["tk_l1_name"]
            bucket["tk_l2_name"] = names[1] or bucket["tk_l2_name"]
            bucket["tk_l3_name"] = names[2] or bucket["tk_l3_name"]
        if kind == "high_potential":
            bucket["high_potential_count"] += 1
        else:
            bucket["keyword_count"] += 1
            bucket["heat_total"] += _as_float(item.search_volume) or 0.0

    for item in high_potential:
        add(item, "high_potential")
    for item in keywords:
        add(item, "keyword")

    groups = list(buckets.values())
    if not groups:
        return []
    hp_pct = _percentile_scores([float(g["high_potential_count"]) for g in groups])
    heat_pct = _percentile_scores([float(g["heat_total"]) for g in groups])
    for index, group in enumerate(groups):
        group["activity_score"] = round(
            0.5 * (hp_pct[index] or 0.0) + 0.5 * (heat_pct[index] or 0.0), 2
        )

    groups.sort(
        key=lambda g: (g["activity_score"], g["heat_total"], g["high_potential_count"]),
        reverse=True,
    )
    return groups[:limit]


# ==================== 13.5 v3 评分 ====================


def score_commodity(
    signal: CandidateSignal,
    *,
    sales_score: float | None,
    card_share: float | None,
    top1_share: float | None,
    now: datetime | None = None,
) -> dict | None:
    """商品力 0-100：增速/分散/新鲜 35:25:40，叠加上销量/商品卡/TOP1 软惩罚。"""
    scores = {
        "growth": _growth_quality(signal),
        "dispersion": _author_dispersion(signal),
        "freshness": _freshness(signal, now),
    }
    if signal.sold_count_inc_rate is None and not signal.sales_series and signal.launch_time is None:
        # 三个子项全部缺失时不占用分母
        return None
    main = _weighted_subscore(scores, COMMODITY_SUB_WEIGHTS) or 0.0

    penalty = 1.0
    if sales_score is not None:
        penalty *= 0.85 + 0.15 * (sales_score / 100.0)
    if card_share is not None:
        card_score = 100.0 if card_share >= 60 else max(0.0, card_share / 60.0 * 100.0)
        penalty *= 0.85 + 0.15 * (card_score / 100.0)
    if top1_share is not None:
        penalty *= 1.0 - 0.3 * max(0.0, top1_share - 40.0) / 60.0

    return {
        "growth": scores["growth"],
        "dispersion": scores["dispersion"],
        "freshness": scores["freshness"],
        "sales_score": sales_score,
        "card_share": card_share,
        "top1_share": top1_share,
        "score": round(max(0.0, min(100.0, main * penalty)), 2),
    }


def score_keyword(keyword: dict | None) -> dict | None:
    """搜索词维度；None 表示商品未匹配热词，不计入分母。"""
    if keyword is None:
        return None
    score = _weighted_subscore(keyword, KEYWORD_SUB_WEIGHTS)
    if score is None:
        return None
    return {**keyword, "score": score}


def score_high_potential(match: dict | None) -> dict | None:
    """高潜力匹配维度；None 表示没有高潜力快照。

    快照存在但未匹配视为该维度缺失，不占用分母（避免未匹配商品被记 0 分压分）。
    """
    if match is None:
        return None
    scores = {key: match.get(key) for key in HIGH_POTENTIAL_SUB_WEIGHTS}
    if not match.get("matched"):
        return {
            **match,
            "category": scores["category"],
            "similarity": 0.0,
            "position_sales": 0.0,
            "score": None,
        }
    score = _weighted_subscore(scores, HIGH_POTENTIAL_SUB_WEIGHTS) or 0.0
    return {**match, **{k: scores[k] for k in scores}, "score": score}


def score_hot(match: dict | None) -> dict | None:
    """热销验证维度；None 表示没有热销快照。

    快照存在但未上榜同样视为缺失，不占用分母。
    """
    if match is None:
        return None
    scores = {key: match.get(key) for key in HOT_SUB_WEIGHTS}
    if not match.get("listed"):
        return {**match, "score": None}
    score = _weighted_subscore(scores, HOT_SUB_WEIGHTS) or 0.0
    return {**match, **{k: scores[k] for k in scores}, "score": score}


def combine_scores(
    commodity: dict | None,
    keyword: dict | None,
    high_potential: dict | None,
    hot: dict | None,
) -> dict:
    """四个一级维度加权，缺失维度重归一化；返回总分与明细。"""
    dimensions = {
        "commodity": (WEIGHT_COMMODITY, commodity),
        "keyword": (WEIGHT_KEYWORD, keyword),
        "high_potential": (WEIGHT_HIGH_POTENTIAL, high_potential),
        "hot": (WEIGHT_HOT, hot),
    }
    available: dict[str, float] = {}
    contributions = 0.0
    detail: dict[str, float] = {}
    for name, (weight, value) in dimensions.items():
        if value is None or value.get("score") is None:
            continue
        available[name] = weight
        detail[name] = value["score"]
        contributions += weight * value["score"]

    denominator = sum(available.values())
    total = round(contributions / denominator, 2) if denominator else 0.0
    return {
        "weight_version": WEIGHT_VERSION,
        "total": total,
        "dimensions": detail,
        "weights_used": available,
        "denominator": round(denominator, 4),
        "data_completeness": round(denominator * 100.0, 2),
    }


def classify_tier(
    total: float,
    *,
    emerging: bool,
    high_potential_snapshot: bool,
    high_potential_matched: bool,
    keyword_top: bool,
    hot_listed: bool,
) -> str:
    """13.8 P0 门槛 + P1/P2/监控分档（榜单表无 REJECTED）。"""
    market_verified = keyword_top or hot_listed
    high_potential_ok = (not high_potential_snapshot) or high_potential_matched
    if total >= P0_SCORE_THRESHOLD and emerging and market_verified and high_potential_ok:
        return TIER_P0
    if total >= P1_SCORE_THRESHOLD:
        return TIER_P1
    if total >= P2_SCORE_THRESHOLD:
        return TIER_P2
    return TIER_MONITOR


# ==================== 商机中心数据读取 ====================


def _latest_market_snapshot(db: Session, client_id: str, region: str):
    return market_service.latest_snapshot(db, client_id, region)


def _market_items(db: Session, model, snapshot_id: str):
    return list(
        db.execute(
            select(model)
            .where(model.snapshot_id == snapshot_id)
            .order_by(model.rank_position.asc(), model.id.asc())
        ).scalars().all()
    )


def build_category_plan(
    db: Session,
    client_id: str,
    *,
    region: str = "MX",
    top_n: int = ACTIVE_CATEGORY_LIMIT,
) -> dict:
    """生成类目采集计划：活跃类目 + FastMoss 映射 + 采集参数。"""
    snapshot = _latest_market_snapshot(db, client_id, region)
    if snapshot is None:
        return {
            "snapshot": None,
            "groups": [],
            "collection_plan": [],
            "warnings": ["没有商机中心快照，请先同步热词/高潜力商品"],
        }

    high_potential = _market_items(db, MarketHighPotentialItem, snapshot.snapshot_id)
    keywords = _market_items(db, MarketKeywordItem, snapshot.snapshot_id)
    groups = group_market_categories(high_potential, keywords, limit=top_n)
    mapped = category_service.build_mappings(db, region, groups)

    plan = []
    for group in mapped:
        if not group.get("fastmoss_l2_cid") and not group.get("fastmoss_l1_cid"):
            continue
        plan.append(
            {
                "tk_category_key": group.get("tk_category_key") or group["category_key"],
                "tk_l1_name": group["tk_l1_name"],
                "tk_l2_name": group["tk_l2_name"],
                "tk_l3_name": group["tk_l3_name"],
                "category_level": group["category_level"],
                "fastmoss_l1_cid": group.get("fastmoss_l1_cid"),
                "fastmoss_l2_cid": group.get("fastmoss_l2_cid"),
                "mapping_level": group.get("match_level"),
                "activity_score": group.get("activity_score"),
                "high_potential_count": group["high_potential_count"],
                "keyword_count": group["keyword_count"],
            }
        )

    warnings: list[str] = []
    if not any(group.get("match_level") == "2" for group in mapped):
        warnings.append("没有可用的 FastMoss 二级类目映射，请先同步 FastMoss 类目树")
    unmatched = [g["tk_l3_name"] or g["tk_l2_name"] or g["tk_l1_name"] for g in mapped if g.get("match_level") == "unmatched"]
    if unmatched:
        warnings.append(f"{len(unmatched)} 个类目未匹配：{'、'.join(unmatched[:5])}")

    return {
        "snapshot": snapshot,
        "groups": mapped,
        "collection_plan": plan,
        "warnings": warnings,
    }


# ==================== 13.4 候选生成 ====================


def _rank_snapshot_filter(mapping: dict, since: datetime):
    clauses = [
        RankSnapshot.source_platform == "FASTMOSS",
        RankSnapshot.status.in_(("COMPLETED", "PARTIAL")),
        RankSnapshot.capture_started_at >= since,
    ]
    l2_cid = mapping.get("fastmoss_l2_cid")
    l1_cid = mapping.get("fastmoss_l1_cid")
    if l2_cid:
        clauses.append(
            or_(
                RankSnapshot.l2_cid == l2_cid,
                and_(RankSnapshot.l2_cid.is_(None), RankSnapshot.category_id == l2_cid),
            )
        )
    elif l1_cid:
        clauses.append(
            or_(
                RankSnapshot.l1_cid == l1_cid,
                and_(RankSnapshot.l1_cid.is_(None), RankSnapshot.category_id == l1_cid),
            )
        )
    else:
        return None
    return and_(*clauses)


def _load_rank_candidates(
    db: Session,
    client_id: str,
    region: str,
    group: dict,
    mapping: dict,
) -> list[RankCandidate]:
    """读取该组最新四榜并过滤到三级类目，跨榜合并同一商品。"""
    since = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(
        hours=RANK_SNAPSHOT_LOOKBACK_HOURS
    )
    condition = _rank_snapshot_filter(mapping, since)
    if condition is None:
        return []
    snapshots = list(
        db.execute(
            select(RankSnapshot)
            .where(RankSnapshot.client_id == client_id, RankSnapshot.region == region, condition)
            .order_by(RankSnapshot.capture_started_at.desc())
        ).scalars().all()
    )
    if not snapshots:
        return []

    # 每种榜单取最新一份快照，避免历史快照重复计入
    latest: dict[str, RankSnapshot] = {}
    for snapshot in snapshots:
        key = snapshot.ranking_variant or snapshot.ranking_type
        if key not in latest:
            latest[key] = snapshot
    snapshot_ids = [snapshot.snapshot_id for snapshot in latest.values()]

    rows = db.execute(
        select(RankEntry, Product, RankSnapshot)
        .join(Product, Product.id == RankEntry.product_id)
        .join(RankSnapshot, RankSnapshot.snapshot_id == RankEntry.snapshot_id)
        .where(RankEntry.snapshot_id.in_(snapshot_ids))
        .order_by(RankEntry.rank_position.asc())
    ).all()

    target_l3 = group.get("tk_l3_name") if group.get("category_level", 3) >= 3 else ""
    merged: dict[str, RankCandidate] = {}
    for entry, product, snapshot in rows:
        metrics = dict(entry.metrics_json or {})
        raw = product.raw_excerpt or {}
        names = metrics.get("all_category_name") or raw.get("all_category_name") or []
        if isinstance(names, str):
            names = [part for part in names.split("/") if part]
        names = [str(name) for name in names if name]
        match_level = _match_l3(names, target_l3)

        key = product.id
        candidate = merged.get(key)
        variant = snapshot.ranking_variant or snapshot.ranking_type or "rank"
        if candidate is None:
            merged[key] = RankCandidate(
                product=product,
                rank_position=entry.rank_position,
                sales=_as_float(entry.sales) or _as_float(metrics.get("sold_count")),
                metrics=metrics,
                category_names=names,
                category_match_level=match_level,
                source_variants=[variant],
            )
        else:
            if entry.rank_position < candidate.rank_position:
                candidate.rank_position = entry.rank_position
                candidate.sales = _as_float(entry.sales) or _as_float(metrics.get("sold_count")) or candidate.sales
                candidate.metrics = {**candidate.metrics, **metrics}
                candidate.category_names = names or candidate.category_names
            if variant not in candidate.source_variants:
                candidate.source_variants.append(variant)
            if match_level and not candidate.category_match_level:
                candidate.category_match_level = match_level

    # 三级过滤：有命中只保留命中项；无命中保留整个二级结果并降级
    matched = [c for c in merged.values() if c.category_match_level]
    if matched:
        return matched
    fallback_level = "2" if mapping.get("fastmoss_l2_cid") else "1"
    for candidate in merged.values():
        candidate.category_match_level = fallback_level
    return list(merged.values())


# ==================== 13.5 组内匹配 ====================


def _keyword_percentiles(keywords: list) -> dict[str, dict]:
    """计算组内热度/竞争百分位（词数 <5 时退化为对数归一化）。"""
    volumes = [_as_float(item.search_volume) for item in keywords]
    online = [_as_float(item.online_products) for item in keywords]
    volume_scores = _percentile_scores(volumes)
    online_scores = _percentile_scores(online)
    use_log = len(keywords) < 5
    result: dict[str, dict] = {}
    for index, item in enumerate(keywords):
        key = item.keyword_norm
        volume = volumes[index]
        if volume is None:
            heat = None
        elif use_log:
            heat = _log_percentile(volume, [v for v in volumes if v is not None])
        else:
            heat = volume_scores[index]
        online_value = online[index]
        if online_value is None:
            competition = None
        elif use_log:
            competition = round(100.0 - _log_percentile(online_value, [v for v in online if v is not None]), 2)
        elif online_scores[index] is not None:
            competition = round(100.0 - online_scores[index], 2)
        else:
            competition = None
        result[key] = {
            "keyword": item.keyword,
            "heat": heat,
            "competition": competition,
            "search_volume": volume,
            "online_products": online_value,
            "rank_position": item.rank_position,
        }
    return result


def _match_keyword(title_norm: str, keyword_stats: dict[str, dict]) -> dict | None:
    """标题与组内热词匹配，取贡献最高者；多词关键词按词序无关的全词包含匹配。"""
    if not title_norm:
        return None
    title_tokens = set(title_norm.split())
    best = None
    best_score = -1.0
    for norm, stats in keyword_stats.items():
        if not norm or len(norm) < 4:
            continue
        keyword_tokens = norm.split()
        if len(keyword_tokens) >= 2:
            if not set(keyword_tokens).issubset(title_tokens):
                continue
        elif norm not in title_norm:
            continue
        contribution = 0.15 * (stats.get("heat") or 0.0) + 0.10 * (stats.get("competition") or 0.0)
        if contribution > best_score:
            best_score = contribution
            best = {
                "matched": True,
                "keyword": stats["keyword"],
                "heat": stats.get("heat"),
                "competition": stats.get("competition"),
                "_contribution": contribution,
            }
    return best


def _hp_position_scores(items: list) -> tuple[list[float | None], list[float | None]]:
    """高潜力商品的位次分与销量分（同组内百分位）。"""
    rank_scores: list[float | None] = []
    total = len(items)
    for item in items:
        position = item.rank_position or 0
        rank_scores.append(
            round(100.0 * (1.0 - (position - 1) / max(total - 1, 1)), 2) if position > 0 else None
        )
    sales_scores = _percentile_scores([_as_float(item.l30d_sales_volume) for item in items])
    return rank_scores, sales_scores


def _hp_exact_index(high_potential: list) -> dict[str, dict]:
    """把全量高潜力商品按 external_product_id 建索引，用于跨分组精确匹配。"""
    rank_scores, sales_scores = _hp_position_scores(high_potential)
    index: dict[str, dict] = {}
    for position, item in enumerate(high_potential):
        if not item.external_product_id:
            continue
        available = [value for value in (rank_scores[position], sales_scores[position]) if value is not None]
        index[item.external_product_id] = {
            "lead_id": item.lead_id,
            "external_product_id": item.external_product_id,
            "title": item.title,
            "position_sales": round(sum(available) / len(available), 2) if available else None,
        }
    return index


def _match_high_potential(
    title_norm: str,
    items: list,
    category_level_score: float | None,
) -> tuple[dict, bool]:
    """高潜力商品匹配；返回（维度明细, 是否快照存在）。"""
    snapshot_exists = bool(items)
    if not snapshot_exists:
        return {}, False

    rank_scores, sales_scores = _hp_position_scores(items)
    best = None
    best_similarity = 0.0
    for index, item in enumerate(items):
        similarity = _title_similarity(title_norm, item.title_norm or item.title)
        if similarity > best_similarity:
            best_similarity = similarity
            position = None
            available = [score for score in (rank_scores[index], sales_scores[index]) if score is not None]
            if available:
                position = sum(available) / len(available)
            best = {
                "matched": True,
                "lead_id": item.lead_id,
                "external_product_id": item.external_product_id,
                "title": item.title,
                "similarity": round(similarity * 100.0, 2),
                "position_sales": round(position, 2) if position is not None else None,
            }

    if best is None or best_similarity < HIGH_POTENTIAL_MATCH_THRESHOLD:
        return {
            "matched": False,
            "category": category_level_score,
            "similarity": 0.0,
            "position_sales": 0.0,
        }, True

    return {
        **best,
        "category": category_level_score,
        "position_sales": best["position_sales"],
    }, True


def _match_hot_product(
    product: Product,
    title_norm: str,
    items: list,
) -> tuple[dict | None, bool]:
    """202 热销卡片匹配；返回（维度明细, 是否快照存在）。"""
    snapshot_exists = bool(items)
    if not snapshot_exists:
        return None, False

    total_items = len(items)
    best_index = None
    best_similarity = 0.0
    for index, item in enumerate(items):
        if item.external_product_id and item.external_product_id == product.external_product_id:
            best_index, best_similarity = index, 1.0
            break
        similarity = _title_similarity(title_norm, item.title_norm or item.title)
        if similarity > best_similarity:
            best_index, best_similarity = index, similarity

    if best_index is None or best_similarity < HOT_PRODUCT_MATCH_THRESHOLD:
        return {"listed": False, "rank": None, "trend": None}, True

    item = items[best_index]
    position = item.rank_position or 0
    rank_score = (
        round(100.0 * (1.0 - (position - 1) / max(total_items - 1, 1)), 2)
        if position > 0
        else None
    )
    return {
        "listed": True,
        "lead_id": item.lead_id,
        "external_product_id": item.external_product_id,
        "title": item.title,
        "rank_position": position,
        "rank": rank_score,
        "trend": None,
    }, True


# ==================== 候选打分与入库 ====================


def _signal_from_candidate(
    candidate: RankCandidate,
    detail: ProductSignal | None,
    *,
    use_detail: bool,
) -> CandidateSignal:
    metrics = candidate.metrics
    raw_detail = (detail.raw_excerpt or {}) if detail else {}
    series = []
    if use_detail and detail and detail.sales_series_json:
        series = [float(x) for x in detail.sales_series_json.get("series", [])]
    return CandidateSignal(
        seven_day_sales=_as_float(raw_detail.get("seven_day_sales")) if use_detail else None,
        product_card_share=_as_float(raw_detail.get("product_card_share")) if use_detail else None,
        sold_count_inc_rate=_as_float(metrics.get("sold_count_inc_rate"))
        or _as_float(candidate.metrics.get("sold_count_inc_rate")),
        top1_author_share=(_as_float(detail.top1_author_share) if use_detail and detail else None)
        or _as_float(metrics.get("top1_author_share")),
        top3_author_share=(_as_float(detail.top3_author_share) if use_detail and detail else None)
        or _as_float(metrics.get("top3_author_share")),
        launch_time=str(metrics.get("launch_time") or metrics.get("ctime") or "") or None,
        sales_series=series,
        comment_growth=_as_float(detail.comment_growth) if use_detail and detail else None,
        author_adoption_growth=(
            _as_float(detail.author_adoption_growth) if use_detail and detail else None
        ),
        source="rank",
    )


def _category_level_score(match_level: str) -> float:
    return {"3": 100.0, "3_fuzzy": 80.0, "2": 60.0, "1": 30.0}.get(match_level, 0.0)


def _score_group_candidate(
    candidate: RankCandidate,
    *,
    group: dict,
    keyword_stats: dict[str, dict],
    high_potential_items: list,
    hot_items: list,
    high_potential_snapshot: bool,
    hot_snapshot_exists: bool,
    sales_percentile: float | None,
    detail: ProductSignal | None,
    use_detail: bool,
    now: datetime,
    hp_exact: dict[str, dict] | None = None,
) -> dict:
    title_norm = normalize_market_text(candidate.product.title)
    keyword_match = _match_keyword(title_norm, keyword_stats)

    category_score = _category_level_score(candidate.category_match_level)
    hp_match, hp_group_has_items = _match_high_potential(
        title_norm, high_potential_items, category_score
    )
    # 快照存在但本组没有高潜力商品/商品未匹配：维度按 0 分计入
    hp_exists = high_potential_snapshot or hp_group_has_items
    if hp_exists and not hp_group_has_items:
        hp_match = {
            "matched": False,
            "category": category_score,
            "similarity": 0.0,
            "position_sales": 0.0,
        }
    # 同一商品 ID 出现在其他类目分组的高潜力列表时，直接判定匹配，避免标题跨语言失配
    exact_hp = (hp_exact or {}).get(candidate.product.external_product_id or "")
    if exact_hp is not None:
        hp_match = {
            "matched": True,
            "lead_id": exact_hp["lead_id"],
            "external_product_id": exact_hp["external_product_id"],
            "title": exact_hp["title"],
            "similarity": 100.0,
            "position_sales": exact_hp["position_sales"],
            "category": category_score,
        }
        hp_group_has_items = True

    hot_match, hot_group_has_items = _match_hot_product(candidate.product, title_norm, hot_items)
    hot_exists = hot_snapshot_exists or hot_group_has_items
    if hot_exists and not hot_group_has_items:
        hot_match = {"listed": False, "rank": None, "trend": None}

    signal = _signal_from_candidate(candidate, detail, use_detail=use_detail)
    card_share = signal.product_card_share if use_detail else None
    top1_share = signal.top1_author_share
    sales_score = sales_percentile

    commodity = score_commodity(
        signal,
        sales_score=sales_score,
        card_share=card_share,
        top1_share=top1_share,
        now=now,
    )
    keyword_dimension = score_keyword(keyword_match)
    hp_dimension = score_high_potential(hp_match if hp_exists else None)
    hot_dimension = score_hot(hot_match if hot_exists else None)

    combined = combine_scores(commodity, keyword_dimension, hp_dimension, hot_dimension)
    keyword_top = bool(keyword_match and (keyword_match.get("heat") or 0) >= KEYWORD_TOP_PERCENTILE)
    hot_listed = bool(hot_match and hot_match.get("listed"))
    emerging = is_emerging(signal) if use_detail else False
    detail_complete = bool(
        use_detail
        and detail is not None
        and _as_float((detail.raw_excerpt or {}).get("seven_day_sales")) is not None
        and _as_float((detail.raw_excerpt or {}).get("product_card_share")) is not None
    )

    tier = classify_tier(
        combined["total"],
        emerging=emerging,
        high_potential_snapshot=hp_exists,
        high_potential_matched=bool(hp_match.get("matched")),
        keyword_top=keyword_top,
        hot_listed=hot_listed,
    )

    category_path = "/".join(
        part for part in (group["tk_l1_name"], group["tk_l2_name"], group["tk_l3_name"]) if part
    )
    market_match = {
        "category": {
            "key": group["category_key"],
            "level": candidate.category_match_level,
            "path": category_path,
            "names": candidate.category_names,
        },
        "keyword": keyword_match,
        "high_potential": hp_match if hp_exists else None,
        "hot_product": hot_match if hot_exists else None,
        "source_variants": sorted(candidate.source_variants),
        "best_rank": candidate.rank_position,
        "detail_complete": detail_complete,
        "tier_reasons": {
            "emerging": emerging,
            "keyword_top": keyword_top,
            "hot_listed": hot_listed,
            "high_potential_snapshot": hp_exists,
            "high_potential_matched": bool(hp_match.get("matched")),
        },
    }
    return {
        "category_path": category_path,
        "category_match_level": candidate.category_match_level,
        "market_match": market_match,
        "score": combined,
        "tier": tier,
        "detail_complete": detail_complete,
        "keyword_top": keyword_top,
        "hot_listed": hot_listed,
        "emerging": emerging,
    }


def generate_rank_queue(
    db: Session,
    client_id: str,
    queue_date: str,
    *,
    region: str = "MX",
    top_n: int = ACTIVE_CATEGORY_LIMIT,
    p0_min: int = P0_MIN,
    p0_limit: int = P0_MAX,
    force: bool = False,
) -> dict:
    """生成榜单选品表（v3）：类目驱动候选 → 粗评/终评 → 分档入库。"""
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    snapshot = _latest_market_snapshot(db, client_id, region)
    if snapshot is None:
        return {
            "skipped": True,
            "reason": "NO_MARKET_SNAPSHOT",
            "warnings": ["没有商机中心快照，跳过榜单选品表"],
            "candidate_count": 0,
            "p0_count": 0,
        }

    captured_at = snapshot.captured_at or now
    if captured_at.tzinfo is not None:
        captured_at = captured_at.astimezone(timezone.utc).replace(tzinfo=None)
    age_minutes = (now - captured_at).total_seconds() / 60.0
    if age_minutes > MARKET_SNAPSHOT_MAX_AGE_MINUTES and not force:
        return {
            "skipped": True,
            "reason": "MARKET_SNAPSHOT_STALE",
            "warnings": [
                f"商机中心快照已 {int(age_minutes)} 分钟未更新（阈值 {MARKET_SNAPSHOT_MAX_AGE_MINUTES} 分钟），跳过榜单选品表"
            ],
            "candidate_count": 0,
            "p0_count": 0,
        }

    high_potential = _market_items(db, MarketHighPotentialItem, snapshot.snapshot_id)
    keywords = _market_items(db, MarketKeywordItem, snapshot.snapshot_id)
    hot_products = _market_items(db, MarketHotProductItem, snapshot.snapshot_id)
    # 全量高潜力商品按商品 ID 建索引，跨分组精确匹配同一商品
    hp_exact = _hp_exact_index(high_potential)
    groups = group_market_categories(high_potential, keywords, limit=top_n)
    mapped_groups = category_service.build_mappings(db, region, groups)

    warnings: list[str] = []
    rows: list[dict] = []
    for group in mapped_groups:
        if not group.get("fastmoss_l2_cid") and not group.get("fastmoss_l1_cid"):
            continue
        candidates = _load_rank_candidates(db, client_id, region, group, group)
        if not candidates:
            continue

        group_keywords = [
            item for item in keywords if _market_group_key(item) == group["category_key"]
        ]
        keyword_stats = _keyword_percentiles(group_keywords) if group_keywords else {}

        group_hp_items = [
            item for item in high_potential if _market_group_key(item) == group["category_key"]
        ]
        group_hot_items = [
            item for item in hot_products if _market_group_key(item) == group["category_key"]
        ]
        high_potential_snapshot = bool(high_potential)
        hot_snapshot_exists = bool(hot_products)

        sales_values = [candidate.sales for candidate in candidates]
        sales_scores = _percentile_scores(sales_values)

        # 详情信号批量读取（每商品取最新一条）
        detail_map: dict[str, ProductSignal] = {}
        product_ids = [candidate.product.id for candidate in candidates]
        if product_ids:
            detail_rows = db.execute(
                select(ProductSignal)
                .where(
                    ProductSignal.client_id == client_id,
                    ProductSignal.product_id.in_(product_ids),
                )
                .order_by(ProductSignal.observed_at.desc())
            ).scalars().all()
            for detail in detail_rows:
                detail_map.setdefault(detail.product_id, detail)

        for index, candidate in enumerate(candidates):
            detail = detail_map.get(candidate.product.id)
            coarse = _score_group_candidate(
                candidate,
                group=group,
                keyword_stats=keyword_stats,
                high_potential_items=group_hp_items,
                hot_items=group_hot_items,
                high_potential_snapshot=high_potential_snapshot,
                hot_snapshot_exists=hot_snapshot_exists,
                sales_percentile=sales_scores[index],
                detail=detail,
                use_detail=False,
                now=now,
                hp_exact=hp_exact,
            )
            final = _score_group_candidate(
                candidate,
                group=group,
                keyword_stats=keyword_stats,
                high_potential_items=group_hp_items,
                hot_items=group_hot_items,
                high_potential_snapshot=high_potential_snapshot,
                hot_snapshot_exists=hot_snapshot_exists,
                sales_percentile=sales_scores[index],
                detail=detail,
                use_detail=True,
                now=now,
                hp_exact=hp_exact,
            )
            rows.append(
                {
                    "candidate": candidate,
                    "coarse": coarse,
                    "final": final,
                }
            )

    # 同一商品可能命中多个类目分组，按最终分只保留最高的一条，避免同日重复入库
    best_by_product: dict[str, dict] = {}
    for row in rows:
        product_id = row["candidate"].product.id
        current = best_by_product.get(product_id)
        if current is None or row["final"]["score"]["total"] > current["final"]["score"]["total"]:
            best_by_product[product_id] = row
    rows = list(best_by_product.values())

    # 全局排序 + P0 配额（5-15）
    rows.sort(key=lambda row: row["final"]["score"]["total"], reverse=True)
    p0_count = 0
    for row in rows:
        if row["final"]["tier"] != TIER_P0:
            continue
        if p0_count < p0_limit:
            p0_count += 1
        else:
            row["final"]["tier"] = TIER_P1
    target_min = min(p0_min, p0_limit)
    if p0_count < target_min:
        for row in rows:
            if p0_count >= target_min:
                break
            final = row["final"]
            if final["tier"] != TIER_P1 or not final["detail_complete"]:
                continue
            reasons = final["market_match"]["tier_reasons"]
            # 补位只补分数，P0 资格条件（高潜力匹配 / 市场验证 / is_emerging）必须全部满足
            high_potential_ok = (not reasons["high_potential_snapshot"]) or reasons["high_potential_matched"]
            market_verified = final["keyword_top"] or final["hot_listed"]
            if not (high_potential_ok and market_verified and final["emerging"]):
                continue
            final["tier"] = TIER_P0
            final["backfilled"] = True
            p0_count += 1

    db.execute(
        delete(CandidateProduct).where(
            CandidateProduct.client_id == client_id,
            CandidateProduct.queue_date == queue_date,
            CandidateProduct.source == SOURCE_RANK_V3,
        )
    )
    for row in rows:
        candidate: RankCandidate = row["candidate"]
        final = row["final"]
        db.add(
            CandidateProduct(
                client_id=client_id,
                product_id=candidate.product.id,
                source=SOURCE_RANK_V3,
                queue_date=queue_date,
                tier=final["tier"],
                hard_filter_json={
                    "soft_signals": {
                        "sales": candidate.sales,
                        "rank_position": candidate.rank_position,
                    },
                },
                score_json={
                    **final["score"],
                    "coarse": row["coarse"]["score"],
                    "detail_complete": final["detail_complete"],
                },
                category_path=final["category_path"],
                category_match_level=final["category_match_level"],
                market_match_json=final["market_match"],
                coarse_score=row["coarse"]["score"]["total"],
                final_score=final["score"]["total"],
                backfilled=bool(final.get("backfilled")),
            )
        )
    db.commit()

    if not rows:
        warnings.append("没有可用的类目榜单候选，请先按采集计划抓取 FastMoss 四榜")
    return {
        "skipped": False,
        "snapshot_id": snapshot.snapshot_id,
        "group_count": len(mapped_groups),
        "candidate_count": len(rows),
        "p0_count": p0_count,
        "warnings": warnings,
    }


def rank_detail_targets(
    db: Session,
    client_id: str,
    *,
    region: str = "MX",
    limit: int = 30,
    top_n: int = ACTIVE_CATEGORY_LIMIT,
) -> list[dict]:
    """两段式生成第一阶段：按粗评分返回榜单候选 top K，供扩展补详情。"""
    snapshot = _latest_market_snapshot(db, client_id, region)
    if snapshot is None:
        return []
    high_potential = _market_items(db, MarketHighPotentialItem, snapshot.snapshot_id)
    keywords = _market_items(db, MarketKeywordItem, snapshot.snapshot_id)
    hot_products = _market_items(db, MarketHotProductItem, snapshot.snapshot_id)
    hp_exact = _hp_exact_index(high_potential)
    groups = category_service.build_mappings(
        db, region, group_market_categories(high_potential, keywords, limit=top_n)
    )

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    best: dict[str, dict] = {}
    for group in groups:
        if not group.get("fastmoss_l2_cid") and not group.get("fastmoss_l1_cid"):
            continue
        candidates = _load_rank_candidates(db, client_id, region, group, group)
        if not candidates:
            continue
        group_keywords = [
            item for item in keywords if _market_group_key(item) == group["category_key"]
        ]
        keyword_stats = _keyword_percentiles(group_keywords) if group_keywords else {}
        group_hp_items = [
            item for item in high_potential if _market_group_key(item) == group["category_key"]
        ]
        group_hot_items = [
            item for item in hot_products if _market_group_key(item) == group["category_key"]
        ]
        sales_scores = _percentile_scores([candidate.sales for candidate in candidates])

        for index, candidate in enumerate(candidates):
            scored = _score_group_candidate(
                candidate,
                group=group,
                keyword_stats=keyword_stats,
                high_potential_items=group_hp_items,
                hot_items=group_hot_items,
                high_potential_snapshot=bool(high_potential),
                hot_snapshot_exists=bool(hot_products),
                sales_percentile=sales_scores[index],
                detail=None,
                use_detail=False,
                now=now,
                hp_exact=hp_exact,
            )
            product_id = candidate.product.id
            total = scored["score"]["total"]
            if product_id not in best or total > best[product_id]["coarse_score"]:
                best[product_id] = {"product": candidate.product, "coarse_score": total}

    ordered = sorted(best.values(), key=lambda row: row["coarse_score"], reverse=True)
    return ordered[:limit]
