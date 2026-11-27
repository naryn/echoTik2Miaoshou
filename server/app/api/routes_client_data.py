"""客户端业务数据路由：商机提报台账、店铺同步状态、业务配置/运行状态。

这些数据原先只存在扩展本地（chrome.storage.local），迁移到服务端后
可跨设备恢复、清本地缓存不丢失。所有接口按 client_id 隔离。
"""

from fastapi import APIRouter, Depends, Path, Query
from sqlalchemy.orm import Session

from app.api import schemas
from app.api.deps import ok, require_client
from app.db import get_db
from app.models import (
    ClientSetting,
    CollectorClient,
    OpportunitySubmission,
    ShopSyncStateRecord,
)

router = APIRouter(prefix="/v1", tags=["client-data"])

# 允许的配置键（避免该接口被当作任意 KV 存储）
_CLIENT_SETTING_KEYS = ("opportunity_config", "opportunity_run_state")
SETTING_KEY_PATTERN = "^(" + "|".join(_CLIENT_SETTING_KEYS) + ")$"


# ---------- 业务配置 / 运行状态 ----------


@router.get("/client-settings/{key}")
def get_client_setting(
    key: str = Path(pattern=SETTING_KEY_PATTERN),
    client: CollectorClient = Depends(require_client),
    db: Session = Depends(get_db),
):
    """读取指定业务配置/运行状态（不存在返回 null）。"""
    row = (
        db.query(ClientSetting)
        .filter(ClientSetting.client_id == client.client_id, ClientSetting.setting_key == key)
        .first()
    )
    return ok({"item": schemas.client_setting_out(row) if row else None})


@router.put("/client-settings/{key}")
def put_client_setting(
    body: schemas.ClientSettingPutRequest,
    key: str = Path(pattern=SETTING_KEY_PATTERN),
    client: CollectorClient = Depends(require_client),
    db: Session = Depends(get_db),
):
    """写入（覆盖）指定业务配置/运行状态。"""
    row = (
        db.query(ClientSetting)
        .filter(ClientSetting.client_id == client.client_id, ClientSetting.setting_key == key)
        .first()
    )
    if row is None:
        row = ClientSetting(client_id=client.client_id, setting_key=key, value=body.value)
        db.add(row)
    else:
        row.value = body.value
    db.commit()
    db.refresh(row)
    return ok(schemas.client_setting_out(row))


# ---------- 店铺同步状态 ----------


@router.get("/shop-sync-states")
def list_shop_sync_states(
    client: CollectorClient = Depends(require_client),
    db: Session = Depends(get_db),
):
    """列出当前账号全部店铺同步状态。"""
    rows = (
        db.query(ShopSyncStateRecord)
        .filter(ShopSyncStateRecord.client_id == client.client_id)
        .all()
    )
    return ok({"items": [schemas.shop_sync_state_out(row) for row in rows]})


@router.post("/shop-sync-states/batch")
def upsert_shop_sync_states(
    body: schemas.ShopSyncStateBatchRequest,
    client: CollectorClient = Depends(require_client),
    db: Session = Depends(get_db),
):
    """批量 upsert 店铺同步状态（按 client_id + shop_id 幂等）。"""
    if not body.items:
        return ok({"upserted": 0})
    shop_ids = [item.shop_id for item in body.items]
    existing = {
        row.shop_id: row
        for row in db.query(ShopSyncStateRecord)
        .filter(
            ShopSyncStateRecord.client_id == client.client_id,
            ShopSyncStateRecord.shop_id.in_(shop_ids),
        )
        .all()
    }
    upserted = 0
    for item in body.items:
        row = existing.get(item.shop_id)
        if row is None:
            row = ShopSyncStateRecord(
                client_id=client.client_id,
                shop_id=item.shop_id,
                last_sync_at=item.last_sync_at,
                total=item.total,
                status_counts=item.status_counts,
            )
            db.add(row)
            existing[item.shop_id] = row
        else:
            row.last_sync_at = item.last_sync_at
            row.total = item.total
            row.status_counts = item.status_counts
        upserted += 1
    db.commit()
    return ok({"upserted": upserted})


# ---------- 商机提报台账 ----------


@router.get("/opportunity/submissions")
def list_opportunity_submissions(
    limit: int = Query(default=500, ge=1, le=2000),
    client: CollectorClient = Depends(require_client),
    db: Session = Depends(get_db),
):
    """按提报时间倒序返回当前账号的提报台账。"""
    rows = (
        db.query(OpportunitySubmission)
        .filter(OpportunitySubmission.client_id == client.client_id)
        .order_by(OpportunitySubmission.happened_at.desc())
        .limit(limit)
        .all()
    )
    return ok({"items": [schemas.opportunity_submission_out(row) for row in rows]})


@router.post("/opportunity/submissions/batch")
def upsert_opportunity_submissions(
    body: schemas.OpportunitySubmissionBatchRequest,
    client: CollectorClient = Depends(require_client),
    db: Session = Depends(get_db),
):
    """批量 upsert 提报台账（按 client_id + submission_id 幂等）。"""
    if not body.items:
        return ok({"upserted": 0})
    ids = [item.submission_id for item in body.items]
    existing = {
        row.submission_id: row
        for row in db.query(OpportunitySubmission)
        .filter(
            OpportunitySubmission.client_id == client.client_id,
            OpportunitySubmission.submission_id.in_(ids),
        )
        .all()
    }
    upserted = 0
    for item in body.items:
        row = existing.get(item.submission_id)
        if row is None:
            row = OpportunitySubmission(
                client_id=client.client_id,
                submission_id=item.submission_id,
                opportunity_id=item.opportunity_id,
                platform_item_id=item.platform_item_id,
                shop_id=item.shop_id,
                status=item.status,
                reason=item.reason,
                score=item.score,
                title=item.title,
                happened_at=item.at,
                dry_run=item.dry_run,
            )
            db.add(row)
            existing[item.submission_id] = row
        else:
            row.status = item.status
            row.reason = item.reason
            row.score = item.score
            row.title = item.title
            row.happened_at = item.at
            row.dry_run = item.dry_run
        upserted += 1
    db.commit()
    return ok({"upserted": upserted})
