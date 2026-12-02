"""跨类目选品池路由：入池、按场景/来源类目筛选查询、移出池。

池数据独立于每日选品队列（candidate_products），只服务「跨类目选品」页面。
"""

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.api import schemas
from app.api.deps import Identity, ok, require_client, require_identity
from app.db import get_db
from app.models import CrossCategoryCandidate
from app.services import cross_category_service
from app.services.errors import forbidden, not_found

router = APIRouter(prefix="/v1/cross-category", tags=["cross-category"])


@router.post("/pool")
def upsert_pool(
    body: schemas.CrossCategoryPoolUpsertRequest,
    client=Depends(require_client),
    db: Session = Depends(get_db),
):
    """批量入池（同一账号 + 商品幂等，重复判断只更新结论）。"""
    result = cross_category_service.upsert_pool_items(
        db, client.client_id, [item.model_dump() for item in body.items]
    )
    return ok(result)


@router.get("/pool")
def list_pool(
    scene: str | None = Query(default=None),
    source_category: str | None = Query(default=None),
    min_score: int | None = Query(default=None, ge=0, le=100),
    keyword: str | None = Query(default=None),
    region: str | None = Query(default=None),
    page: int = Query(default=1, ge=1),
    per_page: int = Query(default=50, ge=1, le=1000),
    client_id: str | None = Query(default=None),
    identity: Identity = Depends(require_identity),
    db: Session = Depends(get_db),
):
    """分页查询当前账号的跨类目池；管理员可传 client_id 查看其他账号。"""
    target_client_id = identity.client.client_id
    if client_id is not None:
        if identity.role != "ADMIN":
            raise forbidden("仅管理员可查看其他账号的跨类目池")
        target_client_id = client_id

    rows, total = cross_category_service.list_pool(
        db,
        target_client_id,
        scene=scene,
        source_category=source_category,
        min_score=min_score,
        keyword=keyword,
        region=(region.strip().upper() if region else None),
        page=page,
        per_page=per_page,
    )
    return ok(
        {
            "items": [schemas.cross_category_out(row, product) for row, product in rows],
            "total": total,
            "page": page,
            "per_page": per_page,
        }
    )


@router.get("/pool/ids")
def list_pool_product_ids(
    scene: str | None = Query(default=None),
    source_category: str | None = Query(default=None),
    min_score: int | None = Query(default=None, ge=0, le=100),
    keyword: str | None = Query(default=None),
    region: str | None = Query(default=None),
    client_id: str | None = Query(default=None),
    identity: Identity = Depends(require_identity),
    db: Session = Depends(get_db),
):
    """返回当前筛选条件下池内全部商品 ID，供前端「勾选全部」一次性选中（不受分页限制）。"""
    target_client_id = identity.client.client_id
    if client_id is not None:
        if identity.role != "ADMIN":
            raise forbidden("仅管理员可查看其他账号的跨类目池")
        target_client_id = client_id

    product_ids = cross_category_service.list_pool_product_ids(
        db,
        target_client_id,
        scene=scene,
        source_category=source_category,
        min_score=min_score,
        keyword=keyword,
        region=(region.strip().upper() if region else None),
    )
    return ok({"product_ids": product_ids, "total": len(product_ids)})


@router.delete("/pool/{pool_id}")
def delete_pool_item(
    pool_id: str,
    client=Depends(require_client),
    db: Session = Depends(get_db),
):
    """移出池（仅限当前账号自己的记录）。"""
    row = db.get(CrossCategoryCandidate, pool_id)
    if row is None:
        raise not_found("跨类目池条目")
    if row.client_id != client.client_id:
        raise forbidden()
    cross_category_service.delete_pool_item(db, client.client_id, pool_id)
    return ok({"deleted": pool_id})


@router.get("/scenes")
def list_scenes():
    """返回允许挂靠的场景清单，供页面筛选与提示。"""
    return ok({"items": list(cross_category_service.ALLOWED_SCENES)})