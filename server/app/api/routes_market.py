"""商机中心路由：热词/高潜力商品/热销商品快照上报与最新数据查询。

服务端不接触紫鸟或 CDP；数据由扩展采集后通过这里入库。
"""

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.api import schemas
from app.api.deps import Identity, ok, require_client, require_identity
from app.db import get_db
from app.models import CollectorClient, MarketHighPotentialItem, MarketHotProductItem, MarketKeywordItem
from app.services import market_service
from app.services.errors import forbidden

router = APIRouter(prefix="/v1/market", tags=["market"])


def _resolve_client_id(identity: Identity, client_id: str | None) -> str:
    """普通账号只能读自身数据；管理员可传 client_id 查看其他账号。"""
    if client_id is None:
        return identity.client.client_id
    if identity.role != "ADMIN":
        raise forbidden("仅管理员可查看其他账号的商机中心数据")
    return client_id


@router.post("/keywords/snapshots")
def create_market_snapshot(
    body: schemas.MarketSnapshotCreateRequest,
    client: CollectorClient = Depends(require_client),
    db: Session = Depends(get_db),
):
    """上报一次商机中心同步（热词 + 高潜力商品 + 热销商品共用一份快照）。"""
    snapshot, created = market_service.create_market_snapshot(
        db, client.client_id, body.model_dump()
    )
    data = schemas.market_snapshot_out(snapshot)
    data["created"] = created
    return ok(data)


@router.get("/keywords/latest")
def latest_keywords(
    region: str = Query(default="MX", min_length=1, max_length=16),
    client_id: str | None = Query(default=None),
    limit: int = Query(default=1000, ge=1, le=2000),
    identity: Identity = Depends(require_identity),
    db: Session = Depends(get_db),
):
    """查询最近一次商机中心同步的热词列表。"""
    target_client_id = _resolve_client_id(identity, client_id)
    snapshot, items = market_service.latest_items(
        db, target_client_id, MarketKeywordItem, region=region, limit=limit
    )
    return ok(
        {
            "snapshot": schemas.market_snapshot_out(snapshot) if snapshot else None,
            "items": [schemas.market_keyword_out(item) for item in items],
        }
    )


@router.get("/high-potential/latest")
def latest_high_potential(
    region: str = Query(default="MX", min_length=1, max_length=16),
    client_id: str | None = Query(default=None),
    limit: int = Query(default=1000, ge=1, le=2000),
    identity: Identity = Depends(require_identity),
    db: Session = Depends(get_db),
):
    """查询最近一次商机中心同步的高潜力商品列表。"""
    target_client_id = _resolve_client_id(identity, client_id)
    snapshot, items = market_service.latest_items(
        db, target_client_id, MarketHighPotentialItem, region=region, limit=limit
    )
    return ok(
        {
            "snapshot": schemas.market_snapshot_out(snapshot) if snapshot else None,
            "items": [schemas.market_high_potential_out(item) for item in items],
        }
    )


@router.get("/hot-products/latest")
def latest_hot_products(
    region: str = Query(default="MX", min_length=1, max_length=16),
    client_id: str | None = Query(default=None),
    limit: int = Query(default=1000, ge=1, le=2000),
    identity: Identity = Depends(require_identity),
    db: Session = Depends(get_db),
):
    """查询最近一次商机中心同步的热销商品卡片列表。"""
    target_client_id = _resolve_client_id(identity, client_id)
    snapshot, items = market_service.latest_items(
        db, target_client_id, MarketHotProductItem, region=region, limit=limit
    )
    return ok(
        {
            "snapshot": schemas.market_snapshot_out(snapshot) if snapshot else None,
            "items": [schemas.market_hot_product_out(item) for item in items],
        }
    )
