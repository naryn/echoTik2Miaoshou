"""商机中心数据服务：热词/高潜力商品/热销商品快照入库与最新数据查询。

商机中心数据更新快，服务端不做缓存：扩展每次全流程重新抓取并上报新快照。
三类数据共用同一个快照 ID，但分表存储，互不混用。
"""

import re
import unicodedata
from datetime import datetime, timezone

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import (
    MarketHighPotentialItem,
    MarketHotProductItem,
    MarketKeywordItem,
    MarketSnapshot,
)
from app.models.orm import new_id, utcnow

_PUNCT_RE = re.compile(r"[^\w\s]", re.UNICODE)
_SPACE_RE = re.compile(r"\s+", re.UNICODE)
# "7.5k+" / "1.2万" / "3.8w" 这类带单位的显示值
_UNIT_VALUE_RE = re.compile(r"^([0-9]+(?:\.[0-9]+)?)\s*([kKmMwW万])?\+?$")
_NUMBER_RE = re.compile(r"-?[0-9]+(?:\.[0-9]+)?")

_UNIT_FACTORS = {
    "k": 1_000,
    "m": 1_000_000,
    "w": 10_000,
    "万": 10_000,
}


def normalize_market_text(value: str | None) -> str:
    """归一化关键词/标题：小写、去重音、去标点、合并空格。"""
    if not value:
        return ""
    text = unicodedata.normalize("NFKD", str(value))
    text = "".join(ch for ch in text if not unicodedata.combining(ch))
    text = _PUNCT_RE.sub(" ", text.lower())
    return _SPACE_RE.sub(" ", text).strip()


def parse_market_number(value) -> float | None:
    """解析接口数值：兼容 int/float、千分位字符串、"7.5k+"、"1.2万"。"""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)

    text = str(value).strip().replace(",", "").replace("，", "")
    if not text:
        return None

    match = _UNIT_VALUE_RE.match(text)
    if match:
        number = float(match.group(1))
        factor = _UNIT_FACTORS.get((match.group(2) or "").lower())
        return number * factor if factor else number

    match = _NUMBER_RE.search(text)
    return float(match.group(0)) if match else None


def parse_market_int(value) -> int | None:
    """解析为整数，无法解析返回 None。"""
    number = parse_market_number(value)
    return int(number) if number is not None else None


def _category_group(item: dict) -> tuple[str, int]:
    """返回（分组键, 类目层级）：优先三级，缺失时向上归到二级/一级。"""
    for level, field in ((3, "level3_cate_name"), (2, "level2_cate_name"), (1, "level1_cate_name")):
        key = normalize_market_text(item.get(field))
        if key:
            return key[:256], level
    return "", 0


def _external_product_id(value) -> tuple[str, bool]:
    """归一化商品 ID；为 0/空时视为缺失（202 卡片普遍如此）。"""
    text = str(value or "").strip()
    if not text or text == "0":
        return "", True
    return text[:128], False


def _normalize_captured_at(value: datetime | None) -> datetime:
    """统一为 naive UTC，与库内其他时间字段保持一致。"""
    if value is None:
        return utcnow()
    if value.tzinfo is not None:
        return value.astimezone(timezone.utc).replace(tzinfo=None)
    return value


def _find_by_request_id(db: Session, client_id: str, request_id: str | None) -> MarketSnapshot | None:
    if not request_id:
        return None
    return db.execute(
        select(MarketSnapshot).where(
            MarketSnapshot.client_id == client_id,
            MarketSnapshot.request_id == request_id,
        )
    ).scalar_one_or_none()


def _merge_keyword_items(items: list[dict]) -> list[dict]:
    """按关键词归一化去重；同一词出现在两个页签时保留热门页签。"""
    merged: dict[str, dict] = {}
    for index, item in enumerate(items):
        lead_id = str(item.get("lead_id") or "").strip()
        if not lead_id:
            continue
        norm = normalize_market_text(item.get("keyword"))[:256]
        key = norm or f"lead:{lead_id}"
        row = {**item, "_index": index}
        current = merged.get(key)
        if current is None:
            merged[key] = row
            continue
        row["_index"] = min(current["_index"], index)
        if current.get("list_kind") == "undiscovered" and row.get("list_kind") == "hot":
            merged[key] = row
        else:
            current["_index"] = row["_index"]
    return list(merged.values())


def create_market_snapshot(db: Session, client_id: str, payload: dict) -> tuple[MarketSnapshot, bool]:
    """写入一次商机中心同步快照；request_id 幂等，重复上报返回已有快照。"""
    existing = _find_by_request_id(db, client_id, payload.get("request_id"))
    if existing is not None:
        return existing, False

    snapshot = MarketSnapshot(
        snapshot_id=new_id("mks"),
        client_id=client_id,
        request_id=payload.get("request_id"),
        region=payload.get("region") or "MX",
        source_url=payload.get("source_url") or "",
        captured_at=_normalize_captured_at(payload.get("captured_at")),
        is_complete=bool(payload.get("is_complete", True)),
        status="COMPLETED" if payload.get("is_complete", True) else "PARTIAL",
        warnings_json=payload.get("warnings") or [],
    )
    db.add(snapshot)
    db.flush()

    keyword_count = 0
    hot_keyword_count = 0
    undiscovered_keyword_count = 0
    for item in _merge_keyword_items(payload.get("keywords") or []):
        lead_id = str(item.get("lead_id") or "").strip()
        list_kind = item.get("list_kind") or "hot"
        db.add(
            MarketKeywordItem(
                snapshot_id=snapshot.snapshot_id,
                lead_id=lead_id[:128],
                keyword=item.get("keyword") or "",
                keyword_norm=normalize_market_text(item.get("keyword"))[:256],
                list_kind=list_kind,
                search_volume=parse_market_int(item.get("search_volume")),
                search_volume_display=(item.get("search_volume_display") or "")[:32],
                search_volume_ring_ratio=item.get("search_volume_ring_ratio"),
                online_products=parse_market_int(item.get("online_products")),
                online_products_display=(item.get("online_products_display") or "")[:32],
                level1_cate_name=(item.get("level1_cate_name") or "")[:256],
                level2_cate_name=(item.get("level2_cate_name") or "")[:256],
                level3_cate_name=(item.get("level3_cate_name") or "")[:256],
                lead_source=(item.get("lead_source") or "")[:64],
                is_new_product=bool(item.get("is_new_product")),
                rank_position=item.get("rank_position") or item["_index"] + 1,
                heat_precision=(item.get("heat_precision") or "exact")[:16],
                raw_excerpt=item.get("raw_excerpt"),
            )
        )
        keyword_count += 1
        if list_kind == "undiscovered":
            undiscovered_keyword_count += 1
        else:
            hot_keyword_count += 1

    high_potential_count = 0
    seen_high_potential: set[str] = set()
    for index, item in enumerate(payload.get("high_potential") or []):
        lead_id = str(item.get("lead_id") or "").strip()
        if not lead_id or lead_id in seen_high_potential:
            continue
        seen_high_potential.add(lead_id)
        external_id, id_missing = _external_product_id(item.get("external_product_id"))
        category_key, category_level = _category_group(item)
        db.add(
            MarketHighPotentialItem(
                snapshot_id=snapshot.snapshot_id,
                lead_id=lead_id[:128],
                external_product_id=external_id,
                id_missing=id_missing,
                title=item.get("title") or "",
                title_norm=normalize_market_text(item.get("title"))[:256],
                image_url=item.get("image_url") or "",
                shop_name=(item.get("shop_name") or "")[:256],
                price_low=parse_market_number(item.get("price_low")),
                price_high=parse_market_number(item.get("price_high")),
                display_price=(item.get("display_price") or "")[:64],
                l30d_sales_volume=parse_market_int(item.get("l30d_sales_volume")),
                l30d_sales_volume_display=(item.get("l30d_sales_volume_display") or "")[:32],
                search_volume=parse_market_int(item.get("search_volume")),
                online_products=parse_market_int(item.get("online_products")),
                potential_score=parse_market_number(item.get("potential_score")),
                gmv=parse_market_number(item.get("gmv")),
                level1_cate_name=(item.get("level1_cate_name") or "")[:256],
                level2_cate_name=(item.get("level2_cate_name") or "")[:256],
                level3_cate_name=(item.get("level3_cate_name") or "")[:256],
                category_key=category_key,
                category_level=category_level,
                rank_position=item.get("rank_position") or index + 1,
                raw_excerpt=item.get("raw_excerpt"),
            )
        )
        high_potential_count += 1

    hot_product_count = 0
    seen_hot_products: set[str] = set()
    seen_hot_titles: set[str] = set()
    for index, item in enumerate(payload.get("hot_products") or []):
        lead_id = str(item.get("lead_id") or "").strip()
        if not lead_id or lead_id in seen_hot_products:
            continue
        external_id, id_missing = _external_product_id(item.get("external_product_id"))
        title_norm = normalize_market_text(item.get("title"))[:256]
        # 无独立商品 ID 的来源（202 卡片）按标题去重；有 TikTok 商品 ID 时同名商品是不同商品，全部保留
        if id_missing and title_norm and title_norm in seen_hot_titles:
            continue
        seen_hot_products.add(lead_id)
        if title_norm:
            seen_hot_titles.add(title_norm)
        db.add(
            MarketHotProductItem(
                snapshot_id=snapshot.snapshot_id,
                lead_id=lead_id[:128],
                external_product_id=external_id,
                title=item.get("title") or "",
                title_norm=title_norm,
                image_url=item.get("image_url") or "",
                shop_name=(item.get("shop_name") or "")[:256],
                price=parse_market_number(item.get("price")),
                display_price=(item.get("display_price") or "")[:64],
                sales=parse_market_int(item.get("sales")),
                sales_display=(item.get("sales_display") or "")[:32],
                search_volume=parse_market_int(item.get("search_volume")),
                online_products=parse_market_int(item.get("online_products")),
                level1_cate_name=(item.get("level1_cate_name") or "")[:256],
                level2_cate_name=(item.get("level2_cate_name") or "")[:256],
                level3_cate_name=(item.get("level3_cate_name") or "")[:256],
                keyword=item.get("keyword") or "",
                lead_source=(item.get("lead_source") or "")[:64],
                rank_position=item.get("rank_position") or index + 1,
                raw_excerpt=item.get("raw_excerpt"),
            )
        )
        hot_product_count += 1

    snapshot.keyword_count = keyword_count
    snapshot.hot_keyword_count = hot_keyword_count
    snapshot.undiscovered_keyword_count = undiscovered_keyword_count
    snapshot.high_potential_count = high_potential_count
    snapshot.hot_product_count = hot_product_count
    db.commit()
    return snapshot, True


def latest_snapshot(db: Session, client_id: str, region: str = "MX") -> MarketSnapshot | None:
    """取该账号指定站点最近一次商机中心快照。"""
    return db.execute(
        select(MarketSnapshot)
        .where(MarketSnapshot.client_id == client_id, MarketSnapshot.region == region)
        .order_by(MarketSnapshot.captured_at.desc(), MarketSnapshot.snapshot_id.desc())
        .limit(1)
    ).scalar_one_or_none()


def latest_items(
    db: Session,
    client_id: str,
    model,
    region: str = "MX",
    limit: int = 1000,
) -> tuple[MarketSnapshot | None, list]:
    """取最近一次快照下的条目（按列表位次升序）。"""
    snapshot = latest_snapshot(db, client_id, region)
    if snapshot is None:
        return None, []
    items = db.execute(
        select(model)
        .where(model.snapshot_id == snapshot.snapshot_id)
        .order_by(model.rank_position.asc(), model.id.asc())
        .limit(limit)
    ).scalars().all()
    return snapshot, list(items)
