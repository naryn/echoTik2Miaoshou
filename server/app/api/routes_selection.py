"""选品模块路由：对标/目标店铺、深度验证信号入库、每日队列生成与查询。"""

from datetime import datetime

from fastapi import APIRouter, Depends, Query
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.api import schemas
from app.api.deps import Identity, ok, require_client, require_identity
from app.db import get_db
from app.models import CollectorClient, Product, WatchlistShop
from app.services import selection_service
from app.services.errors import forbidden, not_found

router = APIRouter(prefix="/v1", tags=["selection"])


# ---------- 对标/目标店铺 ----------


@router.get("/watchlist-shops")
def list_watchlist_shops(
    shop_type: str | None = Query(default=None),
    client: CollectorClient = Depends(require_client),
    db: Session = Depends(get_db),
):
    """列出当前账号的对标/目标店铺（可选按类型过滤）。"""
    query = db.query(WatchlistShop).filter(WatchlistShop.client_id == client.client_id)
    if shop_type:
        query = query.filter(WatchlistShop.shop_type == shop_type)
    items = query.order_by(WatchlistShop.created_at.desc()).all()

    # 附带已采集商品数，便于判断是否需要重新采集店铺
    shop_ids = [item.fastmoss_shop_id for item in items]
    counts: dict[str, int] = {}
    if shop_ids:
        rows = db.query(Product.shop_id, func.count(Product.id)).filter(
            Product.shop_id.in_(shop_ids)
        ).group_by(Product.shop_id).all()
        counts = {str(shop_id): count for shop_id, count in rows}

    data = []
    for item in items:
        payload = schemas.watchlist_shop_out(item)
        payload["product_count"] = counts.get(item.fastmoss_shop_id, 0)
        data.append(payload)
    return ok({"items": data})


@router.post("/watchlist-shops")
def create_watchlist_shop(
    body: schemas.WatchlistShopCreateRequest,
    client: CollectorClient = Depends(require_client),
    db: Session = Depends(get_db),
):
    """新增对标/目标店铺（重复添加返回已有记录）。"""
    existing = (
        db.query(WatchlistShop)
        .filter(
            WatchlistShop.client_id == client.client_id,
            WatchlistShop.shop_type == body.shop_type,
            WatchlistShop.fastmoss_shop_id == body.fastmoss_shop_id,
        )
        .first()
    )
    if existing is not None:
        return ok(schemas.watchlist_shop_out(existing))

    shop = WatchlistShop(
        client_id=client.client_id,
        shop_type=body.shop_type,
        fastmoss_shop_id=body.fastmoss_shop_id,
        shop_name=body.shop_name,
        region=body.region,
    )
    db.add(shop)
    db.commit()
    db.refresh(shop)
    return ok(schemas.watchlist_shop_out(shop))


@router.delete("/watchlist-shops/{shop_id}")
def delete_watchlist_shop(
    shop_id: str,
    client: CollectorClient = Depends(require_client),
    db: Session = Depends(get_db),
):
    """删除当前账号的对标/目标店铺（仅限归属账号）。"""
    shop = db.get(WatchlistShop, shop_id)
    if shop is None:
        raise not_found("对标/目标店铺")
    if shop.client_id != client.client_id:
        raise forbidden()
    db.delete(shop)
    db.commit()
    return ok({"deleted": shop_id})


# ---------- 深度验证信号 ----------


@router.post("/selection/signals")
def upsert_signal(
    body: schemas.SignalUpsertRequest,
    client: CollectorClient = Depends(require_client),
    db: Session = Depends(get_db),
):
    """写入一次商品深度验证信号观测（详情页抓取上报）。"""
    signal = selection_service.upsert_signal(
        db,
        client.client_id,
        external_product_id=body.external_product_id,
        region=body.region,
        platform=body.platform,
        seven_day_sales=body.seven_day_sales,
        product_card_share=body.product_card_share,
        sold_count_inc_rate=body.sold_count_inc_rate,
        author_count=body.author_count,
        top1_author_share=body.top1_author_share,
        top3_author_share=body.top3_author_share,
        comment_growth=body.comment_growth,
        author_adoption_growth=body.author_adoption_growth,
        sales_series=body.sales_series,
        raw_excerpt=body.raw_excerpt,
    )
    return ok(schemas.signal_out(signal))


# ---------- 深度验证任务 ----------


@router.get("/selection/deep-verify-tasks")
def list_deep_verify_tasks(
    limit: int = Query(default=20, ge=1, le=100),
    stale_hours: int = Query(default=24, ge=0, le=720),
    client: CollectorClient = Depends(require_client),
    db: Session = Depends(get_db),
):
    """列出待深度验证的候选商品（近 stale_hours 无信号的），供插件批量抓详情页。"""
    tasks = selection_service.deep_verify_tasks(
        db, client.client_id, limit=limit, stale_hours=stale_hours
    )
    return ok(
        {
            "items": [
                {
                    "product_id": row["product"].id,
                    "external_product_id": row["product"].external_product_id,
                    "region": row["product"].region,
                    "title": row["product"].title,
                    "shop_name": row["product"].shop_name,
                    "image_url": row["product"].image_url,
                    "detail_url": row["product"].detail_url,
                    "best_rank": row["best_rank"],
                    "last_seen_at": schemas.dt(row["last_seen"]),
                }
                for row in tasks
            ]
        }
    )


# ---------- 每日队列 ----------


@router.post("/selection/queue/generate")
def generate_queue(
    body: schemas.QueueGenerateRequest,
    client: CollectorClient = Depends(require_client),
    db: Session = Depends(get_db),
):
    """对候选商品打分并生成当日队列（幂等：重跑覆盖当日旧队列）。"""
    queue_date = body.queue_date or datetime.now().strftime("%Y-%m-%d")
    p0_limit = body.p0_limit or selection_service.P0_QUEUE_MAX
    result = selection_service.generate_daily_queue(
        db, client.client_id, queue_date, p0_limit=p0_limit
    )
    return ok(
        {
            "queue_date": queue_date,
            "candidate_count": result["candidate_count"],
            "p0_count": result["p0_count"],
        }
    )


@router.get("/selection/queue")
def list_queue(
    queue_date: str | None = Query(default=None),
    tier: str | None = Query(default=None),
    client_id: str | None = Query(default=None),
    identity: Identity = Depends(require_identity),
    db: Session = Depends(get_db),
):
    """查询当日/指定档位的队列；管理员可传 client_id 查看其他账号队列。"""
    target_client_id = identity.client.client_id
    if client_id is not None:
        if identity.role != "ADMIN":
            raise forbidden("仅管理员可查看其他账号的队列")
        target_client_id = client_id

    items = selection_service.list_queue(db, target_client_id, queue_date, tier)
    product_ids = [c.product_id for c in items]
    # SQLite 常见构建的绑定参数上限为 999；生产队列可能超过 1000 条，必须分批加载。
    products: dict[str, Product] = {}
    for start in range(0, len(product_ids), 500):
        chunk = product_ids[start : start + 500]
        products.update({p.id: p for p in db.query(Product).filter(Product.id.in_(chunk)).all()})
    return ok(
        {
            "items": [
                schemas.candidate_out(c, products.get(c.product_id)) for c in items
            ]
        }
    )
