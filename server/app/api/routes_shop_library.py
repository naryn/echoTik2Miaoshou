"""店铺库路由：扩展本地店铺缓存的服务端持久化，以及商品→店铺类型只读映射。"""

from fastapi import APIRouter, Depends, Query
from sqlalchemy import or_
from sqlalchemy.orm import Session

from app.api import schemas
from app.api.deps import ok, require_client
from app.db import get_db
from app.models import CollectorClient, Product, ShopLibrary
from app.services.errors import not_found

router = APIRouter(prefix="/v1", tags=["shop-library"])

# 店铺库单次最多返回条数（扩展需要拿全量回填本地缓存）
SHOP_LIBRARY_PAGE_MAX = 5000
# 商品店铺映射默认/最大条数
PRODUCT_MAP_DEFAULT_LIMIT = 5000
PRODUCT_MAP_MAX_LIMIT = 20000


@router.get("/shop-library")
def list_shop_library(
    keyword: str | None = Query(default=None),
    seller_type: int | None = Query(default=None, ge=0, le=3),
    region: str | None = Query(default=None),
    limit: int = Query(default=SHOP_LIBRARY_PAGE_MAX, ge=1, le=SHOP_LIBRARY_PAGE_MAX),
    offset: int = Query(default=0, ge=0),
    client: CollectorClient = Depends(require_client),
    db: Session = Depends(get_db),
):
    """列出当前账号店铺库（支持关键字/类型/站点过滤）。"""
    query = db.query(ShopLibrary).filter(ShopLibrary.client_id == client.client_id)
    if keyword:
        like = f"%{keyword.strip()}%"
        query = query.filter(
            or_(ShopLibrary.shop_name.ilike(like), ShopLibrary.shop_id.ilike(like))
        )
    if seller_type is not None:
        query = query.filter(ShopLibrary.seller_type == seller_type)
    if region:
        query = query.filter(ShopLibrary.region == region)
    total = query.count()
    items = (
        query.order_by(ShopLibrary.updated_at.desc()).offset(offset).limit(limit).all()
    )
    return ok({"items": [schemas.shop_library_out(item) for item in items], "total": total})


@router.post("/shop-library/batch")
def upsert_shop_library(
    body: schemas.ShopLibraryBatchRequest,
    client: CollectorClient = Depends(require_client),
    db: Session = Depends(get_db),
):
    """批量 upsert 店铺库（按 client_id + shop_id 幂等）。"""
    if not body.items:
        return ok({"upserted": 0})
    shop_ids = [item.shop_id.strip() for item in body.items if item.shop_id.strip()]
    existing = {
        row.shop_id: row
        for row in db.query(ShopLibrary)
        .filter(
            ShopLibrary.client_id == client.client_id,
            ShopLibrary.shop_id.in_(shop_ids),
        )
        .all()
    }
    upserted = 0
    for item in body.items:
        shop_id = item.shop_id.strip()
        if not shop_id:
            continue
        row = existing.get(shop_id)
        if row is None:
            row = ShopLibrary(
                client_id=client.client_id,
                shop_id=shop_id,
                shop_name=item.shop_name,
                shop_avatar=item.shop_avatar,
                region=item.region,
                seller_type=item.seller_type,
                source=item.source,
            )
            db.add(row)
            existing[shop_id] = row
            upserted += 1
            continue
        # 已存在：仅补齐非空字段，避免本地缓存覆盖服务端更完整的数据
        changed = False
        for field, value in (
            ("shop_name", item.shop_name),
            ("shop_avatar", item.shop_avatar),
            ("region", item.region),
        ):
            if value and getattr(row, field) != value:
                setattr(row, field, value)
                changed = True
        # 真实类型（fastmoss）优先于推断类型（watchlist）
        if item.seller_type and (
            row.seller_type != item.seller_type
            and (row.source != "fastmoss" or item.source == "fastmoss")
        ):
            row.seller_type = item.seller_type
            row.source = item.source
            changed = True
        if changed:
            upserted += 1
    db.commit()
    return ok({"upserted": upserted})


@router.delete("/shop-library/{shop_id}")
def delete_shop_library(
    shop_id: str,
    client: CollectorClient = Depends(require_client),
    db: Session = Depends(get_db),
):
    """删除当前账号店铺库中的某家店铺（仅限归属账号）。"""
    row = (
        db.query(ShopLibrary)
        .filter(ShopLibrary.client_id == client.client_id, ShopLibrary.shop_id == shop_id)
        .first()
    )
    if row is None:
        raise not_found("店铺库条目")
    db.delete(row)
    db.commit()
    return ok({"deleted": shop_id})


@router.get("/shop-library/product-map")
def list_product_shop_map(
    region: str | None = Query(default=None),
    limit: int = Query(default=PRODUCT_MAP_DEFAULT_LIMIT, ge=1, le=PRODUCT_MAP_MAX_LIMIT),
    client: CollectorClient = Depends(require_client),
    db: Session = Depends(get_db),
):
    """从商品主数据提取 product_id→店铺类型映射，供扩展预热商品缓存。"""
    query = db.query(Product).filter(
        Product.shop_id != "", Product.seller_type.in_((1, 2, 3))
    )
    if region:
        query = query.filter(Product.region == region)
    rows = query.order_by(Product.last_seen_at.desc()).limit(limit).all()
    return ok({"items": [schemas.product_shop_map_out(p) for p in rows]})
