"""跨类目选品池服务：入池、按场景/来源类目/分数筛选、移出池。

池数据与 candidate_products 完全隔离；商品主数据仍复用 products 表，
按 (platform, region, external_product_id) 自然键解析或创建。
"""

from datetime import datetime, timezone

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app.models import CrossCategoryCandidate, Product
from app.services.selection_service import resolve_product

PLATFORM = "tiktok"
# 跨境店 seller_type 口径（与 products 表一致：0 未知 / 1 全托管 / 2 本土 / 3 跨境）
CROSS_BORDER_SELLER_TYPE = 3
ALLOWED_SCENES = (
    "家居收纳",
    "浴室用品",
    "装饰",
    "家庭护理用品",
    "洗衣工具",
    "节庆及派对用品",
    "家居日用",
)


def _as_float(value) -> float | None:
    """把数值/数字字符串归一化为 float；空值返回 None。"""
    if value is None or value == "":
        return None
    try:
        return float(str(value).replace(",", "").strip())
    except (TypeError, ValueError):
        return None


def _as_int(value) -> int | None:
    """把数值/数字字符串归一化为 int；空值返回 None。"""
    number = _as_float(value)
    return int(number) if number is not None else None


def normalize_scenes(value) -> list[str]:
    """只保留 7 个合法场景，去重并保持顺序。"""
    if not isinstance(value, (list, tuple)):
        return []
    seen: set[str] = set()
    scenes: list[str] = []
    for raw in value:
        scene = str(raw or "").strip()
        if scene in ALLOWED_SCENES and scene not in seen:
            seen.add(scene)
            scenes.append(scene)
    return scenes


def upsert_pool_items(db: Session, client_id: str, items: list[dict]) -> dict:
    """批量入池（同一账号 + 商品幂等，重复判断只更新结论）。

    商品必须已在 products 表或由本条数据补齐；缺失商品 ID 的条目计入错误，
    不影响其余条目。
    """
    upserted = 0
    created = 0
    updated = 0
    errors: list[str] = []
    seen: set[tuple[str, str]] = set()

    for index, raw in enumerate(items):
        if not isinstance(raw, dict):
            errors.append(f"第 {index + 1} 条不是对象")
            continue
        external_id = str(raw.get("external_product_id") or "").strip()
        if not external_id:
            errors.append(f"第 {index + 1} 条缺少商品 ID")
            continue
        region = str(raw.get("region") or "MX").strip().upper() or "MX"
        dedup_key = (region, external_id)
        if dedup_key in seen:
            continue
        seen.add(dedup_key)

        product = resolve_product(db, PLATFORM, region, external_id)
        # 榜单上传通常已写入商品信息；这里只补齐缺失字段，不覆盖已有非空值
        for field, value in (
            ("title", raw.get("title")),
            ("shop_id", raw.get("shop_id")),
            ("shop_name", raw.get("shop_name")),
            ("image_url", raw.get("image_url")),
            ("detail_url", raw.get("detail_url")),
        ):
            text = str(value or "").strip()
            if text and not getattr(product, field):
                setattr(product, field, text)
        # 跨类目池只收录跨境店榜单商品：未知店铺类型（0）归一化为跨境（3）；
        # 已知的本土/全托管（1/2）保持原值，交由列表查询过滤剔除，保证池中只展示跨境店。
        if product.seller_type == 0:
            product.seller_type = CROSS_BORDER_SELLER_TYPE
        product.last_seen_at = datetime.now(timezone.utc).replace(tzinfo=None)

        scenes = normalize_scenes(raw.get("scenes"))
        row = db.execute(
            select(CrossCategoryCandidate).where(
                CrossCategoryCandidate.client_id == client_id,
                CrossCategoryCandidate.product_id == product.id,
            )
        ).scalar_one_or_none()
        if row is None:
            row = CrossCategoryCandidate(client_id=client_id, product_id=product.id)
            db.add(row)
            created += 1
        else:
            updated += 1

        row.source_category_id = str(raw.get("source_category_id") or "")[:64]
        row.source_category_name = str(raw.get("source_category_name") or "")[:128]
        row.product_category = str(raw.get("product_category") or "")[:512]
        row.scenes_json = scenes
        row.scenes_text = ",".join(scenes)
        row.light_small = bool(raw.get("light_small"))
        row.score = max(0, min(100, _as_int(raw.get("score")) or 0))
        row.reason = str(raw.get("reason") or "")[:256]
        row.price = _as_float(raw.get("price"))
        row.sales = _as_int(raw.get("sales"))
        row.rank_position = _as_int(raw.get("rank_position"))
        row.snapshot_id = str(raw.get("snapshot_id") or "")[:64] or None
        row.judged_at = datetime.now(timezone.utc).replace(tzinfo=None)
        upserted += 1

    db.commit()
    return {
        "upserted": upserted,
        "created": created,
        "updated": updated,
        "errors": errors,
    }


def _pool_filter_conditions(
    *,
    scene: str | None = None,
    source_category: str | None = None,
    min_score: int | None = None,
    keyword: str | None = None,
    region: str | None = None,
) -> list:
    """构造跨类目池的筛选条件（列表与全选 ID 查询共用，保证口径一致）。"""
    conditions = []
    if scene:
        conditions.append(CrossCategoryCandidate.scenes_text.like(f"%{scene}%"))
    if source_category:
        conditions.append(
            or_(
                CrossCategoryCandidate.source_category_id == source_category,
                CrossCategoryCandidate.source_category_name == source_category,
            )
        )
    if min_score is not None:
        conditions.append(CrossCategoryCandidate.score >= min_score)
    if keyword:
        like = f"%{keyword}%"
        conditions.append(
            or_(Product.title.like(like), Product.external_product_id.like(like))
        )
    if region:
        conditions.append(Product.region == region)
    return conditions


def list_pool(
    db: Session,
    client_id: str,
    *,
    scene: str | None = None,
    source_category: str | None = None,
    min_score: int | None = None,
    keyword: str | None = None,
    region: str | None = None,
    page: int = 1,
    per_page: int = 50,
) -> tuple[list[tuple[CrossCategoryCandidate, Product]], int]:
    """分页查询跨类目池（按分数倒序，同分按最近更新）。

    硬约束：仅返回跨境店（seller_type=3）商品，确保池列表只展示跨境卖家店。
    """
    stmt = (
        select(CrossCategoryCandidate, Product)
        .join(Product, Product.id == CrossCategoryCandidate.product_id)
        .where(
            CrossCategoryCandidate.client_id == client_id,
            Product.seller_type == CROSS_BORDER_SELLER_TYPE,
        )
    )
    count_stmt = (
        select(func.count(CrossCategoryCandidate.pool_id))
        .select_from(CrossCategoryCandidate)
        .join(Product, Product.id == CrossCategoryCandidate.product_id)
        .where(
            CrossCategoryCandidate.client_id == client_id,
            Product.seller_type == CROSS_BORDER_SELLER_TYPE,
        )
    )

    for condition in _pool_filter_conditions(
        scene=scene,
        source_category=source_category,
        min_score=min_score,
        keyword=keyword,
        region=region,
    ):
        stmt = stmt.where(condition)
        count_stmt = count_stmt.where(condition)

    total = db.execute(count_stmt).scalar_one()
    stmt = (
        stmt.order_by(
            CrossCategoryCandidate.score.desc(),
            CrossCategoryCandidate.updated_at.desc(),
        )
        .offset(max(0, (page - 1) * per_page))
        .limit(per_page)
    )
    rows = db.execute(stmt).all()
    return [(row, product) for row, product in rows], int(total)


def list_pool_product_ids(
    db: Session,
    client_id: str,
    *,
    scene: str | None = None,
    source_category: str | None = None,
    min_score: int | None = None,
    keyword: str | None = None,
    region: str | None = None,
) -> list[str]:
    """返回当前筛选条件下跨类目池的全部商品 ID（用于「勾选全部」，不受分页限制）。

    与列表查询共用筛选条件与跨境店硬约束，保证全选范围与列表一致。
    """
    stmt = (
        select(CrossCategoryCandidate.product_id)
        .join(Product, Product.id == CrossCategoryCandidate.product_id)
        .where(
            CrossCategoryCandidate.client_id == client_id,
            Product.seller_type == CROSS_BORDER_SELLER_TYPE,
        )
    )
    for condition in _pool_filter_conditions(
        scene=scene,
        source_category=source_category,
        min_score=min_score,
        keyword=keyword,
        region=region,
    ):
        stmt = stmt.where(condition)
    stmt = stmt.order_by(
        CrossCategoryCandidate.score.desc(),
        CrossCategoryCandidate.updated_at.desc(),
    )
    return [str(pid) for pid in db.execute(stmt).scalars().all()]


def delete_pool_item(db: Session, client_id: str, pool_id: str) -> bool:
    """删除当前账号的一条池记录；不存在或不属于该账号返回 False。"""
    row = db.execute(
        select(CrossCategoryCandidate).where(
            CrossCategoryCandidate.pool_id == pool_id,
            CrossCategoryCandidate.client_id == client_id,
        )
    ).scalar_one_or_none()
    if row is None:
        return False
    db.delete(row)
    db.commit()
    return True