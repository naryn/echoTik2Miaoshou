"""选品模块：硬过滤、emerging 校验、优先级打分、队列分档（纯逻辑）与队列生成/信号入库（DB）。

纯逻辑部分只对归一化后的候选信号做判定与打分，便于单元测试；
DB 部分负责商品深度验证信号入库、候选商品汇集与当日队列持久化。
信号来自两个渠道：
  - 榜单接口字段（环比增速 / 达人数 / 上架时间 / 达人销量拆分）
  - 商品详情页深度验证（近 7 天销量曲线 / 评论增长 / 达人采纳变化）

阈值集中为模块级常量，便于按类目/站点后续调优。
"""

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from app.models import CandidateProduct, Product, ProductSignal, RankEntry, RankSnapshot, WatchlistShop
from app.models.orm import new_id, utcnow

# ---------- 硬过滤阈值 ----------
# FastMoss 详情页「数据总览（近7天）」的最低销量
MIN_SEVEN_DAY_SALES = 30.0
# 「营销策略 → 成交渠道占比」中商品卡的最低占比（%）
MIN_PRODUCT_CARD_SHARE = 60.0
# 近 7 天销量增速保留区间（百分比）
GROWTH_RETAIN_MIN = 20.0
GROWTH_RETAIN_MAX = 200.0
# 增速剔除：低于该值判为过气，高于该值判为疑似刷单
GROWTH_REJECT_STALE = 0.0
GROWTH_REJECT_FRAUD = 500.0
# TOP1 达人销量占比上限（%）：达到即判为过度依赖单一头部
TOP1_SHARE_MAX = 60.0
# 上架时间最大天数：超过判为老品（跟卖者已挤满）
MAX_LISTING_AGE_DAYS = 90

# ---------- 打分权重（合计 1.0） ----------
WEIGHT_GROWTH_QUALITY = 0.35
WEIGHT_AUTHOR_DISPERSION = 0.25
WEIGHT_FRESHNESS = 0.40

# P0 入选的最低总分（0-100）
P0_SCORE_THRESHOLD = 70.0
# 每日 P0 队列数量区间（下限/上限）
P0_QUEUE_MIN = 5
P0_QUEUE_MAX = 15

# 硬过滤结论
HARD_PASS = "PASS"
HARD_WEAK = "WEAK"
HARD_REJECT = "REJECT"

# 队列档位
TIER_P0 = "P0"
TIER_P1 = "P1"
TIER_P2 = "P2"
TIER_REJECTED = "REJECTED"

# 强信号来源：未过线但仍记录为 P2 的来源（对标店铺 / 视频商品榜）
STRONG_SIGNAL_SOURCES = {"shop", "video-rank"}


@dataclass
class CandidateSignal:
    """候选商品归一化信号（供选品判定/打分使用）。"""

    seven_day_sales: float | None = None      # 数据总览选择近 7 天后的总销量
    product_card_share: float | None = None   # 成交渠道占比中的商品卡占比 %
    sold_count_inc_rate: float | None = None  # 销量环比增速 %（如 4.57）
    top1_author_share: float | None = None    # TOP1 达人销量占比 %（0-100）
    top3_author_share: float | None = None    # TOP3 达人销量合计占比 %（0-100）
    launch_time: str | None = None            # 上架时间（ISO 或 yyyy-MM-dd HH:mm:ss）
    sales_series: list[float] = field(default_factory=list)  # 近 7 天销量曲线（时间正序）
    comment_growth: float | None = None       # 评论增长（>0 表示增长）
    author_adoption_growth: float | None = None  # 达人采纳增长（>0 表示增长）
    source: str = "rank"                      # 来源：rank / shop / video-rank


def _parse_time(value: str | None) -> datetime | None:
    """解析上架时间，兼容 FastMoss 与 ISO 格式；解析失败返回 None。"""
    if not value:
        return None
    if isinstance(value, datetime):
        return value
    text = str(value).strip()
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d"):
        try:
            return datetime.strptime(text, fmt)
        except ValueError:
            continue
    return None


def listing_age_days(signal: CandidateSignal, now: datetime | None = None) -> int | None:
    """计算上架天数；上架时间缺失或非法返回 None。"""
    t = _parse_time(signal.launch_time)
    if t is None:
        return None
    now = now or datetime.now(timezone.utc).replace(tzinfo=None)
    return max(0, (now - t).days)


def hard_filter(signal: CandidateSignal, now: datetime | None = None) -> dict:
    """硬过滤：详情页门槛 + 原有增长/达人/上架门槛。

    返回 {"status": PASS/WEAK/REJECT, "reasons": [...], "checks": {...}}。
    新增两项必要条件：近 7 天销量 >=30、商品卡成交占比 >=60%。
    缺字段标为 WEAK（等待下次详情刷新），明确低于门槛则 REJECT。
    """
    checks: dict[str, str] = {}
    reasons: list[str] = []

    # 指标 0：FastMoss 详情页数据总览 / 营销策略
    seven_day_sales = signal.seven_day_sales
    if seven_day_sales is None:
        checks["seven_day_sales"] = HARD_WEAK
        reasons.append("近7天销量缺失")
    elif seven_day_sales < MIN_SEVEN_DAY_SALES:
        checks["seven_day_sales"] = HARD_REJECT
        reasons.append(f"近7天销量 {seven_day_sales:g} < {MIN_SEVEN_DAY_SALES:g}")
    else:
        checks["seven_day_sales"] = HARD_PASS

    card_share = signal.product_card_share
    if card_share is None:
        checks["product_card_share"] = HARD_WEAK
        reasons.append("商品卡成交占比缺失")
    elif card_share < MIN_PRODUCT_CARD_SHARE:
        checks["product_card_share"] = HARD_REJECT
        reasons.append(f"商品卡成交占比 {card_share:.2f}% < {MIN_PRODUCT_CARD_SHARE:g}%")
    else:
        checks["product_card_share"] = HARD_PASS

    # 指标 1：近 7 天销量增速
    growth = signal.sold_count_inc_rate
    if growth is None:
        checks["growth"] = HARD_WEAK
        reasons.append("增速缺失")
    elif growth < GROWTH_REJECT_STALE:
        checks["growth"] = HARD_REJECT
        reasons.append("增速<0% 过气")
    elif growth > GROWTH_REJECT_FRAUD:
        checks["growth"] = HARD_REJECT
        reasons.append(f"增速>{GROWTH_REJECT_FRAUD}% 疑似刷单")
    elif GROWTH_RETAIN_MIN <= growth <= GROWTH_RETAIN_MAX:
        checks["growth"] = HARD_PASS
    else:
        checks["growth"] = HARD_WEAK
        reasons.append(f"增速 {growth:.1f}% 不在保留区间 {GROWTH_RETAIN_MIN}%-{GROWTH_RETAIN_MAX}%")

    # 指标 2：TOP1 达人销量占比
    top1 = signal.top1_author_share
    if top1 is None:
        checks["top1_share"] = HARD_WEAK
        reasons.append("TOP1 达人占比缺失")
    elif top1 >= TOP1_SHARE_MAX:
        checks["top1_share"] = HARD_REJECT
        reasons.append(f"TOP1 达人占比 {top1:.1f}% ≥ {TOP1_SHARE_MAX}% 过度依赖单一头部")
    else:
        checks["top1_share"] = HARD_PASS

    # 指标 3：上架时间
    age = listing_age_days(signal, now)
    if age is None:
        checks["listing_age"] = HARD_WEAK
        reasons.append("上架时间缺失")
    elif age > MAX_LISTING_AGE_DAYS:
        checks["listing_age"] = HARD_REJECT
        reasons.append(f"上架 {age} 天 > {MAX_LISTING_AGE_DAYS} 天 老品")
    else:
        checks["listing_age"] = HARD_PASS

    if any(v == HARD_REJECT for v in checks.values()):
        status = HARD_REJECT
    elif any(v == HARD_WEAK for v in checks.values()):
        status = HARD_WEAK
    else:
        status = HARD_PASS

    return {
        "status": status,
        "reasons": reasons,
        "checks": checks,
        "metrics": {
            "seven_day_sales": seven_day_sales,
            "product_card_share": card_share,
        },
    }


def is_emerging(signal: CandidateSignal) -> bool:
    """增速信号可信度的第二层校验。

    emerging = 销量曲线至少 3 个观测点连续抬升，且存在独立信号
    （评论增长 > 0 或达人采纳增长 > 0），避免把单点涨幅当作可信增速。
    """
    series = signal.sales_series
    if len(series) < 3:
        return False
    for i in range(1, len(series)):
        if series[i] <= series[i - 1]:
            return False
    comment_up = signal.comment_growth is not None and signal.comment_growth > 0
    adoption_up = signal.author_adoption_growth is not None and signal.author_adoption_growth > 0
    return comment_up or adoption_up


def _growth_quality(signal: CandidateSignal) -> float:
    """增速质量 0-100：连续多个观测点抬升 > 单日跳涨 > 走平/回落。"""
    series = signal.sales_series
    if len(series) < 3:
        # 无曲线时退化为依赖环比增速是否在保留区间
        g = signal.sold_count_inc_rate
        if g is not None and GROWTH_RETAIN_MIN <= g <= GROWTH_RETAIN_MAX:
            return 60.0
        return 0.0
    increasing_steps = sum(1 for i in range(1, len(series)) if series[i] > series[i - 1])
    ratio = increasing_steps / (len(series) - 1)
    if ratio >= 0.8:
        return 100.0
    if ratio >= 0.5:
        return 70.0
    if ratio > 0.0:
        return 40.0  # 部分抬升，可能单日跳涨
    return 0.0


def _author_dispersion(signal: CandidateSignal) -> float:
    """达人分散度 0-100：TOP3 合计占比越低可复制性越高。"""
    top3 = signal.top3_author_share
    if top3 is None:
        # 缺 TOP3 时用 TOP1 近似：TOP1 越低分散度越高
        top1 = signal.top1_author_share
        top3 = (top1 or 0.0) * 1.8 if top1 is not None else None
    if top3 is None:
        return 0.0
    return max(0.0, min(100.0, 100.0 - top3))


def _freshness(signal: CandidateSignal, now: datetime | None = None) -> float:
    """新鲜度 0-100：上架时间越短越高，缺失按最低档。"""
    age = listing_age_days(signal, now)
    if age is None:
        return 20.0
    if age <= 7:
        return 100.0
    if age <= 30:
        return 80.0
    if age <= MAX_LISTING_AGE_DAYS:
        return 50.0
    return 10.0


def score_signal(signal: CandidateSignal, now: datetime | None = None) -> dict:
    """加权打分，返回各维度得分与总分（0-100）。"""
    growth = _growth_quality(signal)
    dispersion = _author_dispersion(signal)
    freshness = _freshness(signal, now)
    total = (
        growth * WEIGHT_GROWTH_QUALITY
        + dispersion * WEIGHT_AUTHOR_DISPERSION
        + freshness * WEIGHT_FRESHNESS
    )
    return {
        "growth_quality": round(growth, 2),
        "author_dispersion": round(dispersion, 2),
        "freshness": round(freshness, 2),
        "total": round(total, 2),
    }


def classify_tier(signal: CandidateSignal, hard: dict, score: dict) -> str:
    """按硬过滤结论 + 总分 + 增速可信度判定队列档位。"""
    if hard["status"] == HARD_REJECT:
        # 未过线但来自对标店/视频榜的强信号 → 仅监控记录
        return TIER_P2 if signal.source in STRONG_SIGNAL_SOURCES else TIER_REJECTED
    if hard["status"] == HARD_WEAK:
        # 硬指标过线但某维度偏弱 → 观察备选，次日重打分
        return TIER_P1
    # 硬指标全部 PASS：总分达标且增速可信（连续抬升 + 独立增长信号）才是 P0
    if score["total"] >= P0_SCORE_THRESHOLD and is_emerging(signal):
        return TIER_P0
    return TIER_P1


def build_daily_queue(
    signals: list[CandidateSignal],
    *,
    now: datetime | None = None,
    p0_limit: int = P0_QUEUE_MAX,
    p0_min: int = P0_QUEUE_MIN,
) -> dict:
    """对候选信号做硬过滤 + 打分 + 分档，输出当日队列。

    返回 {"queue": [{"signal", "tier", "hard", "score", "backfilled"}...], "p0_count": n}，
    队列按总分降序排列，P0 数量受 p0_limit 上限约束（超出者降级 P1）；
    若 P0 不足 p0_min，则从硬指标全部 PASS 的 P1 中按总分补足，
    补入项标记 backfilled=True（未通过 is_emerging 门槛，供前端区分展示）。
    """
    now = now or datetime.now(timezone.utc).replace(tzinfo=None)
    rows = []
    for signal in signals:
        hard = hard_filter(signal, now)
        score = score_signal(signal, now)
        tier = classify_tier(signal, hard, score)
        rows.append(
            {"signal": signal, "tier": tier, "hard": hard, "score": score, "backfilled": False}
        )

    # 先按总分降序，保证上限截断与下限补足都优先取高分
    rows.sort(key=lambda r: r["score"]["total"], reverse=True)

    # 上限：超出 p0_limit 的 P0 降级 P1
    p0_count = 0
    for row in rows:
        if row["tier"] == TIER_P0:
            if p0_count < p0_limit:
                p0_count += 1
            else:
                row["tier"] = TIER_P1

    # 下限：从硬指标全部 PASS 的 P1 中按总分补足，并标记为补位
    target_min = min(p0_min, p0_limit)
    if p0_count < target_min:
        for row in rows:
            if p0_count >= target_min:
                break
            if row["tier"] == TIER_P1 and row["hard"]["status"] == HARD_PASS:
                row["tier"] = TIER_P0
                row["backfilled"] = True
                p0_count += 1

    return {"queue": rows, "p0_count": p0_count}


# ==================== DB 层：信号入库 / 候选汇集 / 队列生成 ====================


def _to_float(value) -> float | None:
    """把可能带 % 的字符串/数值归一化为 float。"""
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip().rstrip("%").strip()
    try:
        return float(text)
    except ValueError:
        return None


def resolve_product(db: Session, platform: str, region: str, external_product_id: str) -> Product:
    """按自然键解析商品，不存在则创建。"""
    pid = external_product_id.strip()
    product = db.execute(
        select(Product).where(
            Product.platform == platform,
            Product.region == region,
            Product.external_product_id == pid,
        )
    ).scalar_one_or_none()
    if product is None:
        product = Product(
            platform=platform,
            region=region,
            external_product_id=pid,
            first_seen_at=utcnow(),
            last_seen_at=utcnow(),
        )
        db.add(product)
        db.flush()
    return product


def upsert_signal(
    db: Session,
    client_id: str,
    *,
    external_product_id: str,
    region: str,
    platform: str = "tiktok",
    seven_day_sales=None,
    product_card_share=None,
    sold_count_inc_rate=None,
    author_count=None,
    top1_author_share=None,
    top3_author_share=None,
    comment_growth=None,
    author_adoption_growth=None,
    sales_series: list[float] | None = None,
    raw_excerpt: dict | None = None,
) -> ProductSignal:
    """写入一次商品深度验证信号观测（供队列生成使用）。"""
    product = resolve_product(db, platform, region, external_product_id)
    excerpt = dict(raw_excerpt or {})
    normalized_seven_day_sales = _to_float(seven_day_sales)
    normalized_product_card_share = _to_float(product_card_share)
    if normalized_seven_day_sales is not None:
        excerpt["seven_day_sales"] = normalized_seven_day_sales
    if normalized_product_card_share is not None:
        excerpt["product_card_share"] = normalized_product_card_share
    signal = ProductSignal(
        client_id=client_id,
        product_id=product.id,
        sold_count_inc_rate=_to_float(sold_count_inc_rate),
        author_count=author_count,
        top1_author_share=_to_float(top1_author_share),
        top3_author_share=_to_float(top3_author_share),
        comment_growth=_to_float(comment_growth),
        author_adoption_growth=_to_float(author_adoption_growth),
        sales_series_json={"series": [float(x) for x in sales_series]} if sales_series else None,
        raw_excerpt=excerpt or None,
    )
    db.add(signal)
    db.commit()
    db.refresh(signal)
    return signal


def _latest_signal(db: Session, client_id: str, product_id: str) -> ProductSignal | None:
    return db.execute(
        select(ProductSignal)
        .where(ProductSignal.client_id == client_id, ProductSignal.product_id == product_id)
        .order_by(ProductSignal.observed_at.desc())
    ).scalars().first()


def _latest_rank_entry(db: Session, client_id: str, product_id: str):
    return db.execute(
        select(RankEntry, RankSnapshot)
        .join(RankSnapshot, RankSnapshot.snapshot_id == RankEntry.snapshot_id)
        .where(RankEntry.product_id == product_id, RankSnapshot.client_id == client_id)
        .order_by(RankEntry.observed_at.desc())
    ).first()


def assemble_signal(db: Session, client_id: str, product: Product) -> CandidateSignal:
    """把详情页信号 + 榜单明细合并为用于打分/过滤的候选信号。"""
    sig = _latest_signal(db, client_id, product.id)
    row = _latest_rank_entry(db, client_id, product.id)
    entry, snapshot = (row[0], row[1]) if row else (None, None)
    metrics = (entry.metrics_json or {}) if entry else {}
    raw = product.raw_excerpt or {}
    sig_raw = (sig.raw_excerpt or {}) if sig else {}

    series: list[float] = []
    if sig and sig.sales_series_json:
        series = [float(x) for x in sig.sales_series_json.get("series", [])]

    inc_rate = _to_float(sig.sold_count_inc_rate) if sig else None
    if inc_rate is None:
        inc_rate = _to_float(metrics.get("sold_count_inc_rate"))

    top1 = _to_float(sig.top1_author_share) if sig else None
    top3 = _to_float(sig.top3_author_share) if sig else None
    comment_growth = _to_float(sig.comment_growth) if sig else None
    adoption_growth = _to_float(sig.author_adoption_growth) if sig else None
    seven_day_sales = _to_float(sig_raw.get("seven_day_sales"))
    product_card_share = _to_float(sig_raw.get("product_card_share"))

    launch_time = (
        metrics.get("launch_time")
        or raw.get("launch_time")
        or sig_raw.get("launch_time")
        or metrics.get("ctime")
        or raw.get("ctime")
        or sig_raw.get("ctime")
    )

    source = "rank"
    if snapshot is not None:
        if snapshot.ranking_type == "shop":
            source = "shop"
        elif (snapshot.ranking_variant or "") == "video-rank":
            source = "video-rank"

    return CandidateSignal(
        seven_day_sales=seven_day_sales,
        product_card_share=product_card_share,
        sold_count_inc_rate=inc_rate,
        top1_author_share=top1,
        top3_author_share=top3,
        launch_time=str(launch_time) if launch_time else None,
        sales_series=series,
        comment_growth=comment_growth,
        author_adoption_growth=adoption_growth,
        source=source,
    )


def watched_shop_ids(db: Session, client_id: str, shop_type: str = "BENCHMARK") -> set[str]:
    """当前账号监控的店铺 ID 集合（默认取对标店铺）。"""
    stmt = select(WatchlistShop.fastmoss_shop_id).where(
        WatchlistShop.client_id == client_id,
        WatchlistShop.shop_type == shop_type,
    )
    return set(db.execute(stmt).scalars().all())


def candidate_product_ids(db: Session, client_id: str) -> list[str]:
    """候选商品 = 该账号快照中的商品 ∪ 该账号做过深度验证的商品 ∪ 对标店铺的商品。"""
    from_entries = (
        select(RankEntry.product_id)
        .join(RankSnapshot, RankSnapshot.snapshot_id == RankEntry.snapshot_id)
        .where(RankSnapshot.client_id == client_id)
    )
    from_signals = select(ProductSignal.product_id).where(ProductSignal.client_id == client_id)
    ids = set(db.execute(from_entries).scalars().all())
    ids |= set(db.execute(from_signals).scalars().all())

    # 对标店铺：已采集过的店铺商品即使来自其他账号的快照，也并入候选池
    shop_ids = watched_shop_ids(db, client_id)
    if shop_ids:
        from_shops = select(Product.id).where(Product.shop_id.in_(shop_ids))
        ids |= set(db.execute(from_shops).scalars().all())
    return list(ids)


def deep_verify_tasks(
    db: Session,
    client_id: str,
    limit: int = 20,
    stale_hours: int = 24,
) -> list[dict]:
    """待深度验证的候选商品：近 stale_hours 内没有信号的商品，按最近上榜+最好排名排序。"""
    # SQLite 中 DateTime 以 naive UTC 存储，cutoff 同样使用 naive UTC 比较
    cutoff = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(hours=stale_hours)
    # 只有两项新增硬过滤指标都已采到，才算完成深度验证。
    # 旧版本或页面尚未加载完整时可能写入一条“部分信号”；不能因此在 24 小时内
    # 跳过该商品，否则生成的队列会一直缺少近 7 天销量和商品卡占比。
    recent_signals = db.execute(
        select(ProductSignal.product_id, ProductSignal.raw_excerpt).where(
            ProductSignal.client_id == client_id,
            ProductSignal.observed_at >= cutoff,
        )
    ).all()
    fresh = {
        product_id
        for product_id, raw_excerpt in recent_signals
        if _to_float((raw_excerpt or {}).get("seven_day_sales")) is not None
        and _to_float((raw_excerpt or {}).get("product_card_share")) is not None
    }
    rows = db.execute(
        select(
            RankEntry.product_id,
            func.max(RankEntry.observed_at).label("last_seen"),
            func.min(RankEntry.rank_position).label("best_rank"),
        )
        .join(RankSnapshot, RankSnapshot.snapshot_id == RankEntry.snapshot_id)
        .where(RankSnapshot.client_id == client_id)
        .group_by(RankEntry.product_id)
        .order_by(func.max(RankEntry.observed_at).desc(), func.min(RankEntry.rank_position).asc())
    ).all()

    tasks: list[dict] = []
    for product_id, last_seen, best_rank in rows:
        if product_id in fresh:
            continue
        product = db.get(Product, product_id)
        if product is None:
            continue
        tasks.append({"product": product, "last_seen": last_seen, "best_rank": best_rank})
        if len(tasks) >= limit:
            break
    return tasks


def generate_daily_queue(
    db: Session,
    client_id: str,
    queue_date: str,
    p0_limit: int = P0_QUEUE_MAX,
    p0_min: int = P0_QUEUE_MIN,
) -> dict:
    """对候选商品打分并生成当日队列，幂等（重跑会覆盖当日旧队列）。"""
    product_ids = candidate_product_ids(db, client_id)
    pairs: list[tuple[Product, CandidateSignal]] = []
    for pid in product_ids:
        product = db.get(Product, pid)
        if product is None:
            continue
        pairs.append((product, assemble_signal(db, client_id, product)))

    result = build_daily_queue([sig for _, sig in pairs], p0_limit=p0_limit, p0_min=p0_min)

    # 只清理本次要重写的来源，榜单表 v3 等其他来源保持不动
    sources = {row["signal"].source for row in result["queue"]}
    if sources:
        db.execute(
            delete(CandidateProduct).where(
                CandidateProduct.client_id == client_id,
                CandidateProduct.queue_date == queue_date,
                CandidateProduct.source.in_(sources),
            )
        )
    product_by_signal = {id(sig): product for product, sig in pairs}
    for row in result["queue"]:
        sig = row["signal"]
        product = product_by_signal[id(sig)]
        db.add(
            CandidateProduct(
                client_id=client_id,
                product_id=product.id,
                source=sig.source,
                queue_date=queue_date,
                tier=row["tier"],
                hard_filter_json=row["hard"],
                score_json=row["score"],
                backfilled=row["backfilled"],
            )
        )
    db.commit()
    return {"queue": result["queue"], "p0_count": result["p0_count"], "candidate_count": len(pairs)}


def list_queue(
    db: Session,
    client_id: str,
    queue_date: str | None = None,
    tier: str | None = None,
    table: str | None = None,
) -> list[CandidateProduct]:
    """查询当日/指定档位的队列（账号隔离）。

    默认不返回 REJECTED（未过线且非强信号来源的噪音），仅在显式指定
    tier=REJECTED 时才查询被剔除项。table=rank/shop 用于区分榜单表与店铺表。
    """
    stmt = select(CandidateProduct).where(CandidateProduct.client_id == client_id)
    if queue_date:
        stmt = stmt.where(CandidateProduct.queue_date == queue_date)
    else:
        # 未指定日期时只返回该账号最新一天，避免历史队列无限累积后一次性返回。
        latest_date = (
            select(func.max(CandidateProduct.queue_date))
            .where(CandidateProduct.client_id == client_id)
            .scalar_subquery()
        )
        stmt = stmt.where(CandidateProduct.queue_date == latest_date)
    if table == "shop":
        stmt = stmt.where(CandidateProduct.source == "shop")
    elif table == "rank":
        # 榜单表只吐 v3 类目驱动结果；旧版 rank 行保留供回放，不混入新表
        stmt = stmt.where(CandidateProduct.source == "rank-v3")
    if tier:
        stmt = stmt.where(CandidateProduct.tier == tier)
    else:
        stmt = stmt.where(CandidateProduct.tier != TIER_REJECTED)
    stmt = stmt.order_by(CandidateProduct.queue_date.desc(), CandidateProduct.entered_at.desc())
    return list(db.execute(stmt).scalars().all())

